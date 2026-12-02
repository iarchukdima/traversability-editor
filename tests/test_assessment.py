import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile

import numpy as np

from traversability_editor.assessment import display_points, load_assessment, save_revision


class AssessmentTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.fields = dict(xyz=[(.1, .1, 0), (.3, .1, 0), (.5, .1, 0), (.5, .1, .8)],
                           ij=[(0, 0), (1, 0), (2, 0), (2, 0)], gradient=np.zeros((4, 2)),
                           roughness=np.zeros(4), incline=np.zeros(4), confidence=np.ones(4),
                           origin=np.zeros(2), resolution=.2,
                           node_reasons=np.full((4, 2), 'standing_assessment', dtype='<U40'))
        self.source = self.directory / 'assessment.npz'
        np.savez(self.source, **self.fields, classification=[0, 1, 2, 4], component=[0, 0, 0, 1],
                 metadata=json.dumps({'frame': 'survey'}))
        self.assessment = load_assessment(self.source)

    def test_saves_and_reopens_a_layered_revision(self):
        payload = dict(revision=self.assessment.revision, edits=[[0, 'normal'], [1, 'block'], [2, 'delete']],
                       fills=[[-1, 2, 0, 0, .1, .2, 'terrain']])
        result = save_revision(self.assessment, payload, self.directory / 'edits')
        self.assertEqual(result['states'], [[0, 1], [1, 0], [2, 3], [-1, 2]])
        output = Path(result['path'])
        saved = load_assessment(output)
        np.testing.assert_array_equal(saved.classes, [1, 3, 4, 2])
        np.testing.assert_allclose(saved.arrays['xyz'][-2:], [[.5, .1, .8], [.5, .1, 0]])
        np.testing.assert_array_equal(saved.reasons[1], ['operator_blocked'] * 2)
        self.assertEqual(saved.metadata['parent_assessment_sha256'], self.assessment.revision)
        self.assertEqual(json.loads(output.with_name('edits.json').read_text())['edits'], result['outcomes'])
        np.testing.assert_array_equal(load_assessment(self.source).classes, [0, 1, 2, 4])

    def test_refuses_overlap_and_wrong_source(self):
        destination = self.directory / 'edits'
        draft = dict(revision=self.assessment.revision, edits=[], fills=[[-1, 2, 0, .8, 0, 0, 'normal']])
        with self.assertRaisesRegex(ValueError, 'overlaps'):
            save_revision(self.assessment, draft, destination)
        with self.assertRaisesRegex(ValueError, 'revision'):
            save_revision(self.assessment, draft | {'revision': 'wrong'}, destination)
        self.assertFalse(destination.exists())

    def test_imports_saved_node_permissions_and_display_cloud(self):
        source = self.directory / 'legacy.npz'
        self.fields['node_reasons'][2] = 'operator_blocked'
        np.savez(source, **self.fields, points=self.fields['xyz'],
                 node_modes=[[True, True], [False, True], [False, False], [False, False]])
        with ZipFile(source, 'a') as archive:
            archive.writestr('metadata.json', json.dumps({'frame': 'legacy_survey'}))
        legacy = load_assessment(source)
        self.assertEqual(legacy.metadata['frame'], 'legacy_survey')
        np.testing.assert_array_equal(legacy.classes, [1, 2, 3, 0])
        np.testing.assert_allclose(np.frombuffer(display_points(legacy.points), dtype='<f4').reshape(-1, 3),
                                   self.fields['xyz'])
        result = save_revision(legacy, dict(revision=legacy.revision, edits=[[3, 'normal']]),
                               self.directory / 'legacy-edits')
        np.testing.assert_array_equal(load_assessment(Path(result['path'])).points, legacy.points)


if __name__ == '__main__':
    unittest.main()
