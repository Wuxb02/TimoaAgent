import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from kore_next.application import Application
from kore_next.config import Settings
from kore_next.server import create_app


def test_health_and_json_rpc(tmp_path):
    application = Application(Settings(data_dir=tmp_path / "data", workspace_dir=tmp_path / "workspace"))
    with TestClient(create_app(application)) as client:
        assert client.get("/health").json()["status"] == "ok"
        with client.websocket_connect("/rpc") as ws:
            ws.send_json({"jsonrpc": "2.0", "id": 1, "method": "system.info", "params": {}})
            response = ws.receive_json()
            assert response["id"] == 1
            assert response["result"]["name"] == "TimoaAgent"


def test_rpc_errors_are_structured(tmp_path):
    application = Application(Settings(data_dir=tmp_path / "data", workspace_dir=tmp_path / "workspace"))
    with TestClient(create_app(application)) as client:
        with client.websocket_connect("/rpc") as ws:
            ws.send_json({"jsonrpc": "2.0", "id": "x", "method": "missing", "params": {}})
            assert ws.receive_json()["error"]["code"] == -32601
            ws.send_text("not json")
            assert ws.receive_json()["error"]["code"] == -32700


def test_web_bundle_and_origin_guard(tmp_path):
    web_dir = tmp_path / "web"
    web_dir.mkdir()
    (web_dir / "index.html").write_text("<h1>TimoaAgent</h1>", encoding="utf-8")
    settings = Settings(
        data_dir=tmp_path / "data",
        workspace_dir=tmp_path / "workspace",
        web_dir=web_dir,
        allowed_origins=("http://localhost:8765",),
    )
    with TestClient(create_app(Application(settings)), base_url="http://localhost:8765") as client:
        assert "TimoaAgent" in client.get("/").text
        with client.websocket_connect("/rpc", headers={"host": "localhost:8765", "origin": "http://localhost:8765"}) as ws:
            ws.send_json({"jsonrpc": "2.0", "id": 1, "method": "system.info", "params": {}})
            assert ws.receive_json()["result"]["name"] == "TimoaAgent"
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect("/rpc", headers={"host": "localhost:8765", "origin": "https://untrusted.example"}):
                pass
