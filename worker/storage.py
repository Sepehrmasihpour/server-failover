"""Back up and restore configured SQLite and PostgreSQL databases via S3.

Each batch uploads individual dumps before publishing a manifest; restoration
downloads and verifies the entire batch before changing any database.
"""

import hashlib
import json
import os
import sqlite3
import subprocess
import tempfile
import uuid
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path


class Storage:
    """Wrap the S3-compatible bucket and object operations used by backups."""

    def __init__(self):
        import boto3
        from botocore.config import Config

        # Configure an explicit endpoint and path-style requests for object storage.
        self.client = boto3.client(
            "s3", endpoint_url=os.environ["S3_ENDPOINT"],
            region_name=os.environ["S3_REGION"],
            aws_access_key_id=os.environ["S3_ACCESS_KEY"],
            aws_secret_access_key=os.environ["S3_SECRET_KEY"],
            config=Config(signature_version="s3v4", s3={"addressing_style": "path"},
                          request_checksum_calculation="when_required",
                          response_checksum_validation="when_required"),
        )

    def create_bucket(self, bucket):
        """Create a bucket; callers are responsible for access policy."""
        return self.client.create_bucket(Bucket=bucket)

    def delete_bucket(self, bucket):
        """Delete an empty bucket."""
        return self.client.delete_bucket(Bucket=bucket)

    def buckets(self):
        """List buckets accessible to the configured credentials."""
        return self.client.list_buckets()["Buckets"]

    def objects(self, bucket):
        """Yield objects from every paginated listing response."""
        for page in self.client.get_paginator("list_objects_v2").paginate(Bucket=bucket):
            yield from page.get("Contents", [])

    def delete(self, bucket, key):
        """Delete one object by key."""
        self.client.delete_object(Bucket=bucket, Key=key)

    def upload(self, bucket, key, path, metadata):
        """Upload a local dump and attach its descriptive metadata."""
        self.client.upload_file(str(path), bucket, key, ExtraArgs={"Metadata": metadata})

    def download(self, bucket, key, path):
        """Download an object to a local path."""
        self.client.download_file(bucket, key, str(path))

    def publish(self, bucket, manifest):
        """Replace the pointer to the most recently completed batch."""
        self.client.put_object(Bucket=bucket, Key="latest.json",
                               Body=json.dumps(manifest).encode(), ContentType="application/json")

    def latest(self, bucket):
        """Read the published batch manifest and close its response body."""
        with closing(self.client.get_object(Bucket=bucket, Key="latest.json")["Body"]) as body:
            return json.load(body)


def compose(project, *args, **kwargs):
    """Run Compose in a project directory and propagate execution failures."""
    subprocess.run(["docker", "compose", *args], cwd=project["dir"], check=True,
                   timeout=1800, env={"PATH": os.environ["PATH"], "HOME": "/root"}, **kwargs)


def postgres(project, restoring, path):
    """Stream a PostgreSQL custom-format dump out of or into its service."""
    service = project["service"]
    # Restore requires the database service to be running before pg_restore.
    if restoring:
        compose(project, "up", "-d", "--wait", "--no-deps", service)
    command = ["pg_restore", "--clean", "--if-exists", "--single-transaction"] if restoring else ["pg_dump", "-Fc"]
    # Disable TTY allocation so binary archive bytes pass through unchanged.
    with path.open("rb" if restoring else "wb") as stream:
        compose(project, "exec", "-T", service, *command, "--no-owner", "--no-acl",
                "-U", project["user"], "-d", project["database"],
                **{"stdin" if restoring else "stdout": stream})


def sqlite_copy(source, target):
    """Check a source SQLite database and copy it using SQLite's backup API."""
    with closing(sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True)) as src:
        if src.execute("PRAGMA integrity_check").fetchone() != ("ok",):
            raise ValueError("SQLite integrity check failed")
        with closing(sqlite3.connect(target)) as dst:
            src.backup(dst)


def digest(path):
    """Compute a streaming SHA-256 digest for an uploaded or downloaded file."""
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def backup(store, projects, role):
    """Upload all databases and publish a manifest only after they succeed."""
    batch = uuid.uuid4().hex
    manifest = {"id": batch, "source": role, "created": datetime.now(timezone.utc).isoformat(), "items": {}}
    with tempfile.TemporaryDirectory() as folder:
        # Dumps are made sequentially, so different projects are not atomic together.
        for project in projects:
            path = Path(folder) / "dump"
            name = project["name"]
            if project["type"] == "sqlite":
                sqlite_copy(Path(project["path"]), path)
            else:
                postgres(project, False, path)
            item = {"bucket": project["bucket"], "key": f"{name}/{batch}",
                    "type": project["type"], "sha256": digest(path), "name": name,
                    "created": manifest["created"], "source": role}
            store.upload(item["bucket"], item["key"], path, item)
            manifest["items"][name] = item
            path.unlink()
    # The controller bucket holds the single pointer for the complete batch.
    store.publish(projects[0]["bucket"], manifest)
    return batch


def restore(store, projects, expected=None):
    """Validate, download, and restore the latest complete backup batch."""
    manifest = store.latest(projects[0]["bucket"])
    if expected and manifest["id"] != expected:
        raise ValueError("Unexpected handoff generation")
    if set(manifest["items"]) != {project["name"] for project in projects}:
        raise ValueError("Project inventory mismatch")
    with tempfile.TemporaryDirectory() as folder:
        # Verify every downloaded dump before restoring the first database.
        for project in projects:
            name = project["name"]
            item = manifest["items"][name]
            path = Path(folder) / name
            if item["bucket"] != project["bucket"] or item["type"] != project["type"]:
                raise ValueError("Backup configuration mismatch")
            store.download(item["bucket"], item["key"], path)
            if digest(path) != item["sha256"]:
                raise ValueError("Backup checksum mismatch")
        # Apply the already-verified dumps using the appropriate database tool.
        for project in projects:
            path = Path(folder) / project["name"]
            if project["type"] == "sqlite":
                sqlite_copy(path, Path(project["path"]))
            else:
                postgres(project, True, path)
