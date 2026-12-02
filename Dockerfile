FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=8000

# CJK fonts so mixed Chinese/English text renders with real glyphs (not tofu).
RUN apt-get update \
    && apt-get install -y --no-install-recommends fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /srv

COPY requirements.txt /srv/requirements.txt
RUN pip install --no-cache-dir -r requirements.txt

COPY app /srv/app

EXPOSE 8000

# gunicorn isn't required; Flask's built-in server is enough for this demo.
CMD ["python", "-m", "flask", "--app", "app.server", "run", "--host", "0.0.0.0", "--port", "8000"]
