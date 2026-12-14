from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

class ManagementFixture(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200 if self.path == "/ready" else 404)
        self.end_headers()

ThreadingHTTPServer(("127.0.0.1", 2000), ManagementFixture).serve_forever()
