"""Serve the editor over a revision-bound loopback session."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, HTTPServer
from importlib.resources import files
import json
from pathlib import Path
from secrets import token_urlsafe
import webbrowser

import numpy as np

from .assessment import Assessment, PATCH_LIMIT, save_revision


def serve(assessment: Assessment, name: str, cloud: bytes, destination: Path,
          port: int = 0, launch: bool = True) -> None:
    prefix = f'/{token_urlsafe(24)}/'
    assets = files('traversability_editor').joinpath('static')
    frame = assessment.metadata.get('frame', 'Survey frame')
    patches = np.column_stack((np.round(assessment.arrays['xyz'], 5),
                               np.round(assessment.arrays['gradient'], 5),
                               np.where(assessment.classes <= 2, assessment.classes, 0)))
    dataset = dict(patches=patches.tolist(), resolution=assessment.resolution,
                   origin=assessment.origin.tolist(), revision=assessment.revision,
                   name=name, frame=frame, patch_limit=PATCH_LIMIT)
    pages = {
        '': ('text/html; charset=utf-8', assets.joinpath('index.html').read_bytes()),
        'editor.js': ('text/javascript; charset=utf-8', assets.joinpath('editor.js').read_bytes()),
        'editor.css': ('text/css; charset=utf-8', assets.joinpath('editor.css').read_bytes()),
        'map': ('application/json', json.dumps(dataset, separators=(',', ':'), allow_nan=False).encode()),
        'cloud': ('application/octet-stream', cloud),
    }
    del dataset, patches

    class Handler(BaseHTTPRequestHandler):
        def setup(self):
            self.request.settimeout(10)
            super().setup()

        def log_message(self, _format, *_args):
            pass  # The session URL is a private token.

        def send(self, status, mime, body):
            self.send_response(status)
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Referrer-Policy', 'no-referrer')
            self.send_header('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            page = None
            if self.headers.get('Host') == host and self.path.startswith(prefix):
                page = pages.get(self.path.removeprefix(prefix))
            if page is None:
                self.send(404, 'text/plain', b'Not found')
            else:
                self.send(200, *page)

        def do_POST(self):
            if (self.path != prefix + 'save' or self.headers.get('Host') != host
                    or self.headers.get('Origin') != origin
                    or self.headers.get_content_type() != 'application/json'):
                self.send(403, 'application/json', b'{"error":"Invalid editor origin"}')
                return
            try:
                count = int(self.headers.get('Content-Length', 0))
                if not 0 < count <= 32_000_000:
                    raise ValueError('Invalid edit payload size')
                content = self.rfile.read(count)
                if len(content) != count:
                    raise ValueError('Incomplete edit payload')
                result, status = save_revision(assessment, json.loads(content), destination), 200
            except (ValueError, OSError) as error:
                result, status = {'error': str(error)}, 400
            self.send(status, 'application/json', json.dumps(result).encode())

    with HTTPServer(('127.0.0.1', port), Handler) as server:
        host = f'127.0.0.1:{server.server_port}'
        origin = f'http://{host}'
        url = origin + prefix
        print(url, flush=True)
        if launch:
            webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
