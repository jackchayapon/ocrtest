"""V3.2 cold start: what importing the application loads.

Measured in the G6 image (stage10/evidence/profile/cold-import-staged-*.json): importing
``cryptography`` charges about 15 MB of page cache to the container. Only external-provider
credentials use it, so it is imported when a credential is encrypted or decrypted.
"""
import os
import subprocess
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]


def loaded_at_startup(*names):
    env = {**os.environ, "DATABASE_URL": "postgresql+psycopg://startup:probe@127.0.0.1:1/none"}
    code = "import sys, app.main; print(' '.join(n for n in sys.argv[1:] if n in sys.modules))"
    done = subprocess.run([sys.executable, "-c", code, *names], cwd=BACKEND, env=env,
                          capture_output=True, text=True, timeout=120, check=True)
    return set(done.stdout.split())


def test_cryptography_is_not_imported_when_the_application_starts():
    assert loaded_at_startup("cryptography", "cryptography.fernet") == set()


def test_credentials_still_encrypt_and_decrypt_after_the_lazy_import():
    from cryptography.fernet import Fernet

    from app.core.config import Settings
    from app.services.provider_credentials import decrypt_credential, encrypt_credential
    settings = Settings(external_ocr_encryption_keys=Fernet.generate_key().decode())
    token = encrypt_credential(settings, "test-only-value", "provider-1", "https://ocr.example.test/v1")
    assert decrypt_credential(settings, token, "provider-1", "https://ocr.example.test/v1") == "test-only-value"
