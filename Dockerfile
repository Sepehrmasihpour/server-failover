# Build a Python worker image with Docker Compose, Git, and SSH available.
# Copy the Docker CLI and Compose plugin from the official CLI image.
FROM docker:27-cli AS docker
FROM python:3.12-slim
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
# Install tools needed to update repositories without keeping apt package lists.
RUN apt-get update && apt-get install -y --no-install-recommends git openssh-client && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# Install dependencies before copying application code to improve build caching.
COPY worker/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY worker/*.py .
# Serve the API; Compose and the reverse proxy control external exposure.
EXPOSE 3100
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "3100", "--no-access-log"]
