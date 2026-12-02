"""Launch an offline traversability editing session."""

from argparse import ArgumentParser
from pathlib import Path
from zipfile import BadZipFile

import numpy as np

from .assessment import display_points, load_assessment
from .server import serve


def main(argv=None):
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('assessment', type=Path, help='Assessment or legacy traversability .npz')
    parser.add_argument('--points', type=Path, help='Optional XYZ .npy in the same frame')
    parser.add_argument('--output-dir', type=Path, help='Directory for new revisions')
    parser.add_argument('--port', type=int, default=0, help='Loopback port, assigned automatically by default')
    parser.add_argument('--no-browser', action='store_true', help='Print the URL without opening the browser')
    args = parser.parse_args(argv)
    if not 0 <= args.port <= 65535:
        parser.error('Choose a port between 0 and 65535')
    if args.assessment.suffix != '.npz' or (args.points is not None and args.points.suffix != '.npy'):
        parser.error('Use an assessment .npz and an optional XYZ .npy')
    source = args.assessment.resolve()
    destination = (args.output_dir or source.with_name(source.stem + '-edits')).resolve()
    try:
        assessment = load_assessment(source)
        points = np.load(args.points, mmap_mode='r', allow_pickle=False) if args.points else assessment.points
        cloud = display_points(points)
        serve(assessment, source.stem, cloud, destination, port=args.port, launch=not args.no_browser)
    except (OSError, KeyError, TypeError, ValueError, EOFError, BadZipFile) as error:
        parser.exit(1, f'Traversability editor: {error}\n')


if __name__ == '__main__':
    main()
