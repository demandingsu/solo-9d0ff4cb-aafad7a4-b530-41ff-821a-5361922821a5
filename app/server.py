"""Flask entry point: serves the big-text reading page and a sample text."""
from __future__ import annotations

import os

from flask import Flask, render_template, send_from_directory

app = Flask(
    __name__,
    static_folder="static",
    template_folder="templates",
)

SAMPLE_PATH = os.path.join(os.path.dirname(__file__), "sample.txt")
LONG_SAMPLE_PATH = os.path.join(os.path.dirname(__file__), "long-sample.txt")


@app.get("/")
def index():
    return render_template("index.html")


@app.get("/api/sample")
def sample_text():
    with open(SAMPLE_PATH, "r", encoding="utf-8") as fh:
        return fh.read(), 200, {"Content-Type": "text/plain; charset=utf-8"}


@app.get("/api/long-sample")
def long_sample_text():
    """~100k-char mixed CN/EN workload (paragraphs <= 500 chars) for the
    on-demand pagination demo and benchmarks."""
    with open(LONG_SAMPLE_PATH, "r", encoding="utf-8") as fh:
        return fh.read(), 200, {"Content-Type": "text/plain; charset=utf-8"}


@app.get("/healthz")
def healthz():
    return {"ok": True}, 200


# Also serve the sample as a static download for convenience.
@app.get("/sample.txt")
def sample_download():
    return send_from_directory(
        os.path.dirname(SAMPLE_PATH), "sample.txt", mimetype="text/plain; charset=utf-8"
    )


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8000"))
    app.run(host="0.0.0.0", port=port)
