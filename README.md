# Traversability editor

An offline browser editor for layered traversability patches. Select patches in Top or Tilted view, mark Normal, Terrain only or blocked, delete patches, or fill empty cells at the selected height. Toggle the point cloud and use the height controls to work on individual layers. Download a draft to resume editing against the same source revision.

## Run

Use Python 3.11 or newer.

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install .
traversability-editor assessment.npz --points cloud.npy
```

The editor opens in your browser on loopback. `--no-browser` prints the session URL. Keep the command running while editing and press Ctrl+C when finished. If a cloud is included in the archive, the editor uses it by default. An optional `--points` file supplies a display cloud in the same XYZ frame.

**Save revision** writes `assessment.npz` and `edits.json` inside a new timestamped directory beside the input. Set `--output-dir` to choose another location. Open the saved `assessment.npz` to continue from that revision and pass the same point cloud if needed.

## Map files

Assessment files contain XYZ support centers, grid cells, gradients, roughness, incline, confidence, grid origin and resolution, class codes, and deciding reasons. This includes the full-map assessment `.npz` produced alongside a Rerun recording. Legacy Hospital traversability archives supply their starting classifications through the Normal and Terrain node permissions.

Saved revisions contain offline manual patch labels and record the source digest. Route validation and live navigation admission are separate workflows.

## Development

```sh
PYTHONPATH=src python -m unittest discover -s tests -v
```
