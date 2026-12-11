FROM python:3.12-slim
# insightface pulls in opencv-python, which needs these system libraries
RUN apt-get update && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py .
# Models (about 300 MB) are downloaded on first start into this volume and checked by insightface.
ENV FACE_MODEL_ROOT=/models
VOLUME ["/models"]
RUN useradd -r -u 10001 face && mkdir -p /models && chown face /models
USER face
EXPOSE 8001
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8001"]
