"""测试凭据仅在单个用例内共享，禁止读写用户钥匙串。"""

import pytest

from kore_next.secrets import SecretStore


@pytest.fixture(autouse=True)
def isolated_secrets(monkeypatch):
    values = {}

    def read(store, provider, *, allow_environment=True):
        return values.get((store.path, provider), "")

    def write(store, provider, secret):
        values[store.path, provider] = secret

    monkeypatch.setattr(SecretStore, "get", read)
    monkeypatch.setattr(SecretStore, "set", write)
