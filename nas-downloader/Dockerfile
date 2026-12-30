FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt && useradd --uid 1000 --create-home downloader
COPY nas_downloader ./nas_downloader
RUN chmod -R a+rX /app/nas_downloader
USER 1000:1000
EXPOSE 8092
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8092/health', timeout=3).read()"
CMD ["python", "-m", "nas_downloader"]
