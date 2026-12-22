"""Tests for the optional Keenable web-search backend.

Keenable is used only when KEENABLE_API_KEY is set and neither Tavily nor
DeepSeek is configured, so the existing dispatch order is unchanged.
"""

from __future__ import annotations

import json
import urllib.error

import pytest

from src.tool_system.context import ToolContext
from src.tool_system.errors import ToolInputError
from src.tool_system.tools.web_search import (
    _keenable_search,
    _web_search_call,
    is_web_search_configured,
)


class _FakeResp:
    def __init__(self, payload):
        self._d = json.dumps(payload).encode("utf-8")

    def read(self, _n=None):
        return self._d

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


@pytest.fixture(autouse=True)
def _no_ambient_keys(monkeypatch):
    monkeypatch.delenv("TAVILY_API_KEY", raising=False)
    monkeypatch.delenv("DEEPSEEK_API_KEY", raising=False)
    monkeypatch.delenv("KEENABLE_API_KEY", raising=False)
    monkeypatch.setattr("src.secret_store._config_env", lambda: {})
    # The DeepSeek key lookup imports the provider registry. Stub it so these
    # tests cover Keenable dispatch without that import.
    monkeypatch.setattr(
        "src.tool_system.tools.web_search._deepseek_search_api_key",
        lambda: None,
    )


def _ctx(tmp_path=None):
    return ToolContext(workspace_root=tmp_path or ".")


def test_keenable_key_alone_configures_search(monkeypatch):
    monkeypatch.setenv("KEENABLE_API_KEY", "kee-test")
    assert is_web_search_configured() is True


def test_parses_results_and_request_shape(monkeypatch):
    monkeypatch.setenv("KEENABLE_API_KEY", " kee-test123 ")
    payload = {
        "results": [
            {
                "title": "Python",
                "url": "https://python.org",
                "snippet": "The official site",
                "description": "",
            },
            {
                "title": "Docs",
                "url": "https://docs.python.org",
                "snippet": "Documentation",
                "description": "",
            },
        ]
    }
    captured: dict = {}

    def fake_urlopen(req, timeout=None):
        captured["url"] = req.full_url
        captured["method"] = req.get_method()
        captured["headers"] = dict(req.header_items())
        captured["body"] = json.loads(req.data)
        return _FakeResp(payload)

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    hits = _keenable_search("python", num=5)

    assert len(hits) == 2
    assert hits[0]["title"] == "Python"
    assert hits[0]["url"] == "https://python.org"
    assert hits[0]["snippet"] == "The official site"
    assert captured["url"] == "https://api.keenable.ai/v1/search"
    assert captured["method"] == "POST"
    headers = {k.lower(): v for k, v in captured["headers"].items()}
    assert headers["x-api-key"] == "kee-test123"
    assert headers["x-keenable-title"] == "Claw Codex"
    assert captured["body"] == {"query": "python", "max_results": 5}


def test_http_error_is_surfaced(monkeypatch):
    monkeypatch.setenv("KEENABLE_API_KEY", "kee-bad")

    def fake_urlopen(req, timeout=None):
        raise urllib.error.HTTPError(req.full_url, 401, "Unauthorized", {}, None)

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    with pytest.raises(ToolInputError) as exc:
        _keenable_search("python")
    assert "401" in str(exc.value)


def test_full_call_uses_keenable_when_only_its_key_is_set(monkeypatch, tmp_path):
    monkeypatch.setenv("KEENABLE_API_KEY", "kee-test")
    payload = {
        "results": [
            {
                "title": "T",
                "url": "https://t.example",
                "snippet": "snippet here",
                "description": "",
            }
        ]
    }
    monkeypatch.setattr(
        "urllib.request.urlopen", lambda req, timeout=None: _FakeResp(payload)
    )

    result = _web_search_call({"query": "test query"}, _ctx(tmp_path))
    assert result.name == "WebSearch"
    assert result.output["query"] == "test query"
    blocks = result.output["results"]
    assert any(
        isinstance(b, dict) and b.get("tool_use_id") == "keenable-search" for b in blocks
    )


def test_tavily_still_wins_when_a_keenable_key_is_also_set(monkeypatch, tmp_path):
    monkeypatch.setenv("TAVILY_API_KEY", "tvly-test")
    monkeypatch.setenv("KEENABLE_API_KEY", "kee-test")
    captured: list[str] = []

    def fake_urlopen(req, timeout=None):
        captured.append(req.full_url)
        return _FakeResp({"results": [{"title": "T", "url": "https://t.example", "content": "x"}]})

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    result = _web_search_call({"query": "test query"}, _ctx(tmp_path))
    assert captured == ["https://api.tavily.com/search"]
    blocks = result.output["results"]
    assert any(
        isinstance(b, dict) and b.get("tool_use_id") == "tavily-search" for b in blocks
    )
