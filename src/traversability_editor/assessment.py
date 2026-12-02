"""Load patch arrays and save revision-bound manual marks."""

from __future__ import annotations

from dataclasses import dataclass
from hashlib import file_digest
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from time import time_ns

import numpy as np


ARRAY_SHAPES = dict(xyz=(3,), ij=(2,), gradient=(2,), roughness=(), incline=(), confidence=())
CLASSES = ('Unknown support', 'Normal', 'Terrain only', 'Measured obstruction', 'Caution')
ACTIONS = {'normal': 1, 'terrain': 2, 'block': 3, 'delete': 0}
PATCH_LIMIT = 1_000_000
DISPLAY_POINT_LIMIT = 200_000


@dataclass(frozen=True)
class Assessment:
    arrays: dict[str, np.ndarray]
    classes: np.ndarray
    reasons: np.ndarray
    components: np.ndarray
    origin: np.ndarray
    resolution: float
    metadata: dict
    revision: str
    points: np.ndarray | None


def load_assessment(path: Path) -> Assessment:
    with path.open('rb') as source:
        revision = file_digest(source, 'sha256').hexdigest()
        source.seek(0)
        with np.load(source, allow_pickle=False) as data:
            arrays = {key: data[key] for key in ARRAY_SHAPES}
            count = len(arrays['xyz'])
            origin = data['origin']
            resolution = float(data['resolution'])
            reasons = data['node_reasons'].astype('<U40', copy=False)
            if 'classification' in data:
                classes = data['classification']
                components = data['component']
                metadata = json.loads(str(data['metadata']))
            else:
                modes = data['node_modes']
                if modes.shape != (count, 2) or modes.dtype.kind != 'b' or reasons.shape != (count, 2):
                    raise ValueError('Expected Normal and Terrain permissions and reasons for each patch')
                blocked = (reasons == 'operator_blocked').all(axis=1)
                classes = np.where(modes[:, 0], 1, np.where(modes[:, 1], 2, np.where(blocked, 3, 0)))
                components = np.full(count, -1, dtype=int)
                metadata = json.loads(data['metadata.json']) if 'metadata.json' in data else {}
            points = data['points'] if 'points' in data else None
    if not 0 < count <= PATCH_LIMIT or origin.shape != (2,) or not np.isfinite(origin).all():
        raise ValueError(f'Expected a finite patch grid with at most {PATCH_LIMIT:,} patches')
    if not np.isfinite(resolution) or resolution <= 0:
        raise ValueError('Expected a positive patch resolution')
    for key, shape in ARRAY_SHAPES.items():
        values = arrays[key]
        if values.shape != (count, *shape) or values.dtype.kind not in 'iuf' or not np.isfinite(values).all():
            raise ValueError(f'Invalid patch array {key}')
    if arrays['ij'].dtype.kind not in 'iu':
        raise ValueError('Expected integer patch coordinates')
    if (reasons.shape != (count, 2) or components.shape != (count,) or classes.shape != (count,)
            or classes.dtype.kind not in 'iu' or np.any((classes < 0) | (classes >= len(CLASSES)))
            or not isinstance(metadata, dict)):
        raise ValueError('Invalid patch classifications or metadata')
    return Assessment(arrays, classes.astype(np.uint8, copy=False), reasons, components, origin,
                      resolution, metadata, revision, points)


def display_points(points: np.ndarray | None) -> bytes:
    if points is None:
        return b''
    if points.ndim != 2 or points.shape[1] != 3 or points.dtype.kind not in 'iuf':
        raise ValueError('Expected an XYZ point cloud with shape N × 3')
    if len(points) > DISPLAY_POINT_LIMIT:
        points = points[np.linspace(0, len(points) - 1, DISPLAY_POINT_LIMIT, dtype=np.intp)]
    with np.errstate(over='ignore', invalid='ignore'):
        points = points.astype('<f4', copy=False)
    if not np.isfinite(points).all():
        raise ValueError('Point cloud display coordinates must be finite float32 values')
    return points.tobytes()


def _read_edits(payload, assessment):
    if not isinstance(payload, dict) or payload.get('revision') != assessment.revision:
        raise ValueError('Open the assessment revision this draft belongs to')
    edits, fills = payload.get('edits'), payload.get('fills', [])
    if not isinstance(edits, list) or not isinstance(fills, list) or not edits and not fills:
        raise ValueError('Stage at least one patch edit')
    count = len(assessment.classes)
    change = {}
    for row in edits:
        if not isinstance(row, list) or len(row) != 2:
            raise ValueError('Invalid patch selection')
        index, action = row
        if (type(index) is not int or not 0 <= index < count or index in change
                or type(action) is not str or action not in ACTIONS):
            raise ValueError('An edit has an invalid or duplicate patch selection')
        change[index] = action

    limit = float(np.finfo(np.float32).max)
    new = {}
    for row in fills:
        if not isinstance(row, list) or len(row) != 7:
            raise ValueError('Invalid new patch')
        key, i, j, z, gx, gy, action = row
        if (type(key) is not int or key >= 0 or key in new
                or any(type(value) is not int or abs(value) >= 2**31 for value in (i, j))
                or any(type(value) not in (int, float) or not -limit <= value <= limit for value in (z, gx, gy))
                or type(action) is not str or action not in ACTIONS):
            raise ValueError('Invalid or duplicate new patch')
        new[key] = (i, j, z, gx, gy, action)
    return change, new


def _fill_arrays(assessment, keep, new):
    cells = np.asarray([(row[0], row[1]) for row in new.values()], dtype=int).reshape(-1, 2)
    z = np.asarray([row[2] for row in new.values()], dtype=float)
    gradients = np.asarray([(row[3], row[4]) for row in new.values()], dtype=float).reshape(-1, 2)
    levels = {tuple(cell): [] for cell in cells}
    for cell, old in zip(assessment.arrays['ij'][keep], assessment.arrays['xyz'][keep, 2], strict=True):
        if (column := levels.get(tuple(cell))) is not None:
            column.append(old)
    for cell, height in zip(cells, z, strict=True):
        column = levels[tuple(cell)]
        if any(abs(old - height) <= 1e-5 for old in column):
            raise ValueError('A new patch overlaps an existing patch at the same height')
        column.append(height)
    xyz = np.column_stack((assessment.origin + (cells + .5) * assessment.resolution, z))
    if not np.isfinite(xyz).all():
        raise ValueError('New patch coordinates must be finite')
    zeros = np.zeros(len(new))
    return dict(xyz=xyz, ij=cells, gradient=gradients, roughness=zeros,
                incline=np.degrees(np.arctan(np.linalg.norm(gradients, axis=1))), confidence=zeros)


def save_revision(assessment: Assessment, payload: dict, directory: Path) -> dict:
    edits, pending = _read_edits(payload, assessment)
    new = {key: row for key, row in pending.items() if row[-1] != 'delete'}
    keep = np.ones(len(assessment.classes), dtype=bool)
    classes, reasons = assessment.classes.copy(), assessment.reasons.copy()
    outcomes, states = [], []
    for index, action in edits.items():
        outcome = dict(id=index, action=action, created=False)
        outcomes.append(outcome)
        if action == 'delete':
            keep[index] = False
            outcome['status'] = 'deleted'
            states.append([index, 3])
        elif action == 'block':
            changed = not (reasons[index] == 'operator_blocked').all()
            outcome.update(status='blocked', changed=bool(changed))
            if changed:
                classes[index] = 3
                reasons[index] = 'operator_blocked'
                states.append([index, 0])
        else:
            code = ACTIONS[action]
            changed = classes[index] != code
            outcome.update(status='applied', mode_changed=bool(changed))
            if changed:
                classes[index] = code
                reasons[index] = ('manual_mode', 'terrain_not_required') if code == 1 else (
                    'manual_terrain_only', 'manual_mode')
                states.append([index, code])

    total = int(keep.sum()) + len(new)
    if not 0 < total <= PATCH_LIMIT:
        raise ValueError(f'Keep between 1 and {PATCH_LIMIT:,} patches in the revision')
    result = dict(path=None, outcomes=outcomes, states=states)
    if not states and not new:
        return result

    arrays = {key: values[keep] for key, values in assessment.arrays.items()}
    classes, reasons, components = classes[keep], reasons[keep], assessment.components[keep]
    if new:
        additions = _fill_arrays(assessment, keep, new)
        arrays = {key: np.concatenate((values, additions[key])) for key, values in arrays.items()}
        new_classes, new_reasons = [], []
        for key, row in new.items():
            action = row[-1]
            code = ACTIONS[action]
            new_classes.append(code)
            if action == 'block':
                new_reasons.append(('operator_blocked', 'operator_blocked'))
                outcomes.append(dict(id=key, action=action, status='blocked', changed=True, created=True))
                states.append([key, 0])
            else:
                new_reasons.append(('manual_mode', 'terrain_not_required') if code == 1 else (
                    'manual_terrain_only', 'manual_mode'))
                outcomes.append(dict(id=key, action=action, status='applied', mode_changed=True, created=True))
                states.append([key, code])
        classes = np.r_[classes, np.asarray(new_classes, dtype=np.uint8)]
        reasons = np.concatenate((reasons, new_reasons), axis=0)
        components = np.r_[components, np.full(len(new), -1, dtype=int)]

    metadata = assessment.metadata | {
        'assessed_patches': total,
        'classes': list(CLASSES),
        'counts': dict(zip(CLASSES, np.bincount(classes, minlength=len(CLASSES)).tolist(), strict=True)),
        'parent_assessment_sha256': assessment.revision,
        'interpretation': 'Offline manual patch labels. Standing support and route checks are separate.',
    }
    directory.mkdir(parents=True, exist_ok=True)
    final = directory / f'manual-{time_ns()}'
    with TemporaryDirectory(dir=directory, prefix='.manual-') as staged:
        stage = Path(staged)
        if assessment.points is not None:
            arrays['points'] = assessment.points
        np.savez_compressed(stage / 'assessment.npz', **arrays, origin=assessment.origin,
                            resolution=assessment.resolution, classification=classes, node_reasons=reasons,
                            component=components, metadata=json.dumps(metadata))
        (stage / 'edits.json').write_text(
            json.dumps({'parent_sha256': assessment.revision, 'edits': outcomes}, indent=2) + '\n')
        stage.rename(final)
    return result | {'path': str(final / 'assessment.npz')}
