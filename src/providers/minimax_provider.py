"""Minimax provider implementation using Anthropic-compatible API."""

from __future__ import annotations

from typing import Generator, Optional, Any

try:
    import anthropic  # type: ignore
except ModuleNotFoundError:  # pragma: no cover
    class _MissingAnthropic:
        class Anthropic:  # type: ignore[no-redef]
            def __init__(self, *args, **kwargs):
                raise ModuleNotFoundError(
                    "anthropic package is not installed. Install optional dependencies to use MinimaxProvider."
                )

    anthropic = _MissingAnthropic()

from .base import BaseProvider, ChatResponse, MessageInput, TextChunkCallback


def _model_request_kwargs(model: str, kwargs: dict[str, Any]) -> dict[str, Any]:
    """Apply current MiniMax thinking rules without changing custom models."""
    prepared = dict(kwargs)
    if model not in ("MiniMax-M3.1-Flash", "MiniMax-M4", "MiniMax-M3"):
        return prepared
    extra_body = dict(prepared.get("extra_body") or {})
    if "extra_body" in prepared:
        prepared["extra_body"] = extra_body
    if model != "MiniMax-M3":
        # Merge before applying defaults: an unrelated extra_body must not
        # overwrite a valid top-level effort. Explicit extra_body values win.
        output_config = dict(prepared.get("output_config") or {})
        output_config.update(extra_body.pop("output_config", None) or {})
        if output_config.get("effort") not in ("low", "medium", "high", "xhigh", "max"):
            output_config["effort"] = "max"
        prepared["output_config"] = output_config
        prepared["thinking"] = {"type": "adaptive"}
        extra_body.pop("thinking", None)
        for options in (prepared, extra_body):
            options.pop("service_tier", None)
            options.pop("reasoning_split", None)
    else:
        for options in (prepared, extra_body):
            thinking = options.get("thinking")
            if isinstance(thinking, dict) and thinking.get("type") in (
                "enabled", "adaptive", "disabled"
            ):
                options["thinking"] = {
                    "type": "disabled" if thinking["type"] == "disabled" else "adaptive"
                }
    return prepared


def _usage_token_count(usage: Any, field: str) -> int:
    value = getattr(usage, field, 0)
    return int(value) if isinstance(value, (int, float)) else 0


class MinimaxProvider(BaseProvider):
    """Minimax AI provider using Anthropic-compatible API.

    Minimax provides an Anthropic-compatible endpoint at api.minimax.io/anthropic.
    Uses the Anthropic SDK with Minimax-specific models.
    """

    provider_id = "minimax"

    DEFAULT_BASE_URL = "https://api.minimax.io/anthropic"

    def __init__(
        self, api_key: str, base_url: Optional[str] = None, model: Optional[str] = None
    ):
        """Initialize Minimax provider.

        Args:
            api_key: Minimax API key
            base_url: Base URL (optional, defaults to Minimax Anthropic-compatible endpoint)
            model: Default model (default: MiniMax-M3.1-Flash)
        """
        resolved_base_url = base_url or self.DEFAULT_BASE_URL
        super().__init__(api_key, resolved_base_url, model or "MiniMax-M3.1-Flash")

        self._client_kwargs: dict[str, Any] = {"api_key": api_key}
        if resolved_base_url:
            self._client_kwargs["base_url"] = resolved_base_url
        self.client = None

    def _ensure_client(self):
        if self.client is not None:
            return self.client
        # Minimax speaks the Anthropic wire through the same SDK, the same
        # ``_stream_abort`` guard and the same query-loop retry lane, so it has
        # the same exposure to the SDK's tight 5s connect default that made a
        # routine TLS hiccup fail a whole turn. Share the phase-split timeout
        # rather than re-deriving it. (Deliberately NOT sharing
        # ``add_cache_breakpoints`` -- that asymmetry is documented in
        # ``anthropic_provider.chat_stream_response``.)
        from .anthropic_provider import _client_timeout

        client_kwargs = dict(self._client_kwargs)
        timeout = _client_timeout()
        if timeout is not None:
            client_kwargs.setdefault("timeout", timeout)
        self.client = anthropic.Anthropic(**client_kwargs)
        return self.client

    def _prepare_messages(self, messages: list[Any]) -> list[dict[str, Any]]:
        """Base preparation + removal of foreign passthrough blocks.

        Minimax speaks the Anthropic wire format, which rejects unknown
        content-block types — a mid-session ``/model`` switch away from
        the ChatGPT-subscription provider must not leak its
        ``openai_responses_item`` replay blocks here. Same strip as
        ``AnthropicProvider._prepare_messages``.
        """
        prepared = super()._prepare_messages(messages)
        from .openai_responses import strip_responses_item_blocks
        return strip_responses_item_blocks(prepared)

    def _build_chat_response(
        self,
        response: Any,
        *,
        request_service_tier: str = "standard",
    ) -> ChatResponse:
        content_text = ""
        tool_uses: list[dict[str, Any]] = []

        for block in response.content:
            block_type = getattr(block, "type", "text")
            if block_type == "text":
                text_val = getattr(block, "text", "")
                if text_val is not None:
                    content_text += str(text_val)
            elif block_type == "tool_use":
                tool_uses.append({
                    "id": str(getattr(block, "id", "")),
                    "name": str(getattr(block, "name", "")),
                    "input": dict(getattr(block, "input", {})),
                })

        usage = getattr(response, "usage", None)
        response_service_tier = getattr(usage, "service_tier", None)
        service_tier = (
            response_service_tier
            if response_service_tier in ("standard", "priority")
            else request_service_tier
        )
        return ChatResponse(
            content=content_text,
            model=getattr(response, "model", self.model or ""),
            usage={
                "input_tokens": _usage_token_count(usage, "input_tokens"),
                "output_tokens": _usage_token_count(usage, "output_tokens"),
                "cache_creation_input_tokens": _usage_token_count(
                    usage, "cache_creation_input_tokens"
                ),
                "cache_read_input_tokens": _usage_token_count(
                    usage, "cache_read_input_tokens"
                ),
                "service_tier": service_tier,
            },
            finish_reason=str(getattr(response, "stop_reason", "stop")),
            tool_uses=tool_uses if tool_uses else None,
        )

    def chat(
        self,
        messages: list[MessageInput],
        tools: Optional[list[dict[str, Any]]] = None,
        **kwargs
    ) -> ChatResponse:
        """Synchronous chat completion.

        Args:
            messages: List of chat messages
            tools: Optional list of tool schemas
            **kwargs: Additional parameters

        Returns:
            Chat response
        """
        model = self._get_model(**kwargs)
        kwargs = _model_request_kwargs(model, kwargs)
        max_tokens = kwargs.get("max_tokens", 4096)
        request_service_tier = (
            "priority"
            if (kwargs.get("extra_body") or {}).get(
                "service_tier", kwargs.get("service_tier")
            ) == "priority"
            else "standard"
        )

        system = kwargs.pop("system", None)

        # Convert messages
        minimax_messages = self._prepare_messages(messages)

        # Make API call
        client = self._ensure_client()
        extra_kwargs: dict[str, Any] = {}
        if tools:
            extra_kwargs["tools"] = tools

        response = client.messages.create(
            model=model,
            max_tokens=max_tokens,
            messages=minimax_messages,
            **({"system": system} if system else {}),
            **extra_kwargs,
            **{k: v for k, v in kwargs.items() if k not in ["model", "max_tokens", "tools"]},
        )

        return self._build_chat_response(
            response,
            request_service_tier=request_service_tier,
        )

    def chat_stream(
        self,
        messages: list[MessageInput],
        tools: Optional[list[dict[str, Any]]] = None,
        **kwargs
    ) -> Generator[str, None, None]:
        """Streaming chat completion.

        Args:
            messages: List of chat messages
            tools: Optional list of tool schemas
            **kwargs: Additional parameters

        Yields:
            Chunks of response content
        """
        model = self._get_model(**kwargs)
        kwargs = _model_request_kwargs(model, kwargs)
        max_tokens = kwargs.get("max_tokens", 4096)

        # Convert messages
        minimax_messages = self._prepare_messages(messages)

        # Stream API call
        client = self._ensure_client()
        extra_kwargs: dict[str, Any] = {}
        if tools:
            extra_kwargs["tools"] = tools

        with client.messages.stream(
            model=model,
            max_tokens=max_tokens,
            messages=minimax_messages,
            **extra_kwargs,
            **{k: v for k, v in kwargs.items() if k not in ["model", "max_tokens", "tools"]},
        ) as stream:
            for text in stream.text_stream:
                yield text

    def chat_stream_response(
        self,
        messages: list[MessageInput],
        tools: Optional[list[dict[str, Any]]] = None,
        on_text_chunk: TextChunkCallback | None = None,
        abort_signal: Any = None,
        **kwargs
    ) -> ChatResponse:
        """Stream Minimax response with abort-signal-aware cancellation.

        Minimax wraps the anthropic SDK against its compatible
        endpoint, so the same response-close listener pattern
        AnthropicProvider uses works here too. The bookkeeping lives
        in ``StreamAbortGuard``; this provider only owns the
        SDK-specific iteration shape (``with client.messages.stream``
        + ``stream.text_stream`` + ``get_final_message``).
        """
        from ._stream_abort import StreamAbortGuard

        guard = StreamAbortGuard(abort_signal)
        guard.raise_if_pre_aborted()

        model = self._get_model(**kwargs)
        kwargs = _model_request_kwargs(model, kwargs)
        max_tokens = kwargs.get("max_tokens", 4096)
        request_service_tier = (
            "priority"
            if (kwargs.get("extra_body") or {}).get(
                "service_tier", kwargs.get("service_tier")
            ) == "priority"
            else "standard"
        )
        system = kwargs.pop("system", None)
        minimax_messages = self._prepare_messages(messages)

        client = self._ensure_client()
        extra_kwargs: dict[str, Any] = {}
        if tools:
            extra_kwargs["tools"] = tools

        streamed_text = ""
        final_message: Any = None
        try:
            with client.messages.stream(
                model=model,
                max_tokens=max_tokens,
                messages=minimax_messages,
                **({"system": system} if system else {}),
                **extra_kwargs,
                **{k: v for k, v in kwargs.items() if k not in ["model", "max_tokens", "tools"]},
            ) as stream, guard.attach(stream):
                for text in stream.text_stream:
                    if not text:
                        continue
                    streamed_text += text
                    if on_text_chunk is not None:
                        on_text_chunk(text)
                try:
                    final_message = stream.get_final_message()
                except Exception:
                    final_message = None
        except Exception as streaming_exc:
            guard.reraise_if_aborted(streaming_exc)
            raise

        # Stream exited normally but abort may have fired between
        # ``__exit__`` and here.
        guard.raise_if_post_aborted()

        if final_message is not None:
            return self._build_chat_response(
                final_message,
                request_service_tier=request_service_tier,
            )

        return ChatResponse(
            content=streamed_text,
            model=model,
            usage={},
            finish_reason="stop",
            tool_uses=None,
        )

    def get_available_models(self) -> list[str]:
        """Get list of available Minimax models.

        Returns:
            List of model names
        """
        from . import PROVIDER_INFO

        return list(PROVIDER_INFO["minimax"]["available_models"])
