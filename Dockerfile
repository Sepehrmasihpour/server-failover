FROM python:3.12-slim
WORKDIR /app
COPY worker/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt && useradd --no-create-home --uid 10001 app
COPY worker/main.py .
USER app
EXPOSE 3100
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "3100", "--no-access-log"]
