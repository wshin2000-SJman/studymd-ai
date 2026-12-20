import asyncio
import ipaddress
import json
import socket
import threading
from contextlib import asynccontextmanager, suppress
from typing import Any, AsyncGenerator, List, Literal, Optional
from urllib.parse import urlparse
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
import httpx

from .config import (
    SettingsUpdate,
    get_public_settings,
    load_settings,
    mask_key,
    resolve_provider_from_model,
    save_settings,
    validate_notes_dir,
)

router = APIRouter(prefix="/api", tags=["chat-and-settings"])

_litellm_module: Any = None
_litellm_import_lock = threading.Lock()
_sse_semaphore = asyncio.Semaphore(4)


def _load_litellm_sync() -> Any:
    global _litellm_module
    if _litellm_module is None:
        with _litellm_import_lock:
            if _litellm_module is None:
                import litellm

                litellm.drop_params = True
                _litellm_module = litellm
    return _litellm_module


async def get_litellm() -> Any:
    if _litellm_module is not None:
        return _litellm_module
    return await asyncio.to_thread(_load_litellm_sync)


async def warmup_litellm() -> None:
    try:
        await get_litellm()
    except asyncio.CancelledError:
        raise
    except Exception:
        pass


def _validate_api_base(url: str, allow_local: bool = False) -> str:
    """Validate api_base against SSRF (blocks non-HTTP schemes, private/metadata/loopback IPs)."""
    cleaned = url.strip().rstrip("/")
    if not cleaned:
        return ""

    parsed = urlparse(cleaned)
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()

    if scheme not in ("http", "https") or not host:
        raise HTTPException(status_code=400, detail="유효한 http/https Base URL을 입력해 주세요.")

    is_localhost = host in ("localhost", "127.0.0.1", "::1")
    if is_localhost:
        if not allow_local:
            raise HTTPException(
                status_code=400,
                detail="로컬 주소(localhost/127.0.0.1)는 Ollama 제공자에서만 사용할 수 있습니다.",
            )
        return cleaned

    if scheme != "https":
        raise HTTPException(
            status_code=400,
            detail="외부 API Base URL은 보안을 위해 https:// 만 허용됩니다.",
        )

    # Resolve host and block private, loopback, link-local (169.254.169.254), reserved IPs
    try:
        addr_infos = socket.getaddrinfo(host, parsed.port or 443, type=socket.SOCK_STREAM)
    except socket.gaierror:
        raise HTTPException(status_code=400, detail="API Base URL 호스트를 찾을 수 없습니다.")

    for info in addr_infos:
        ip_str = info[4][0]
        try:
            ip_obj = ipaddress.ip_address(ip_str)
        except ValueError:
            continue
        if (
            ip_obj.is_private
            or ip_obj.is_loopback
            or ip_obj.is_link_local
            or ip_obj.is_multicast
            or ip_obj.is_reserved
            or ip_obj.is_unspecified
        ):
            raise HTTPException(
                status_code=400,
                detail="내부망 또는 예약된 IP 대역은 API Base URL로 사용할 수 없습니다.",
            )

    return cleaned


class ChatMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(..., min_length=1, max_length=50000)


class ChatStreamRequest(BaseModel):
    messages: List[ChatMessage] = Field(..., min_length=1, max_length=100)
    note_title: Optional[str] = Field(default=None, max_length=300)
    note_context: Optional[str] = Field(default=None, max_length=50000)
    model: Optional[str] = Field(default=None, max_length=200)


class FollowUpStreamRequest(BaseModel):
    selected_text: str = Field(..., min_length=1, max_length=20000)
    surrounding_context: str = Field(default="", max_length=20000)
    question: str = Field(..., min_length=1, max_length=4000)
    note_title: Optional[str] = Field(default=None, max_length=300)
    insert_mode: Literal["below", "footnote"] = "below"
    model: Optional[str] = Field(default=None, max_length=200)


def _sse_event(payload: dict) -> str:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


async def _build_litellm_kwargs(model_override: Optional[str] = None) -> dict:
    settings = load_settings()
    model = (model_override or settings.model).strip()
    if not model:
        raise HTTPException(status_code=400, detail="설정에서 사용할 모델을 지정해 주세요.")

    provider = resolve_provider_from_model(model, settings.provider)
    api_key = settings.api_keys.get(provider, "").strip()

    if provider != "ollama" and not api_key:
        raise HTTPException(
            status_code=400,
            detail=f"설정창에서 '{provider}' API 키를 먼저 입력해 주세요.",
        )

    kwargs: dict = {"model": model}
    if api_key:
        kwargs["api_key"] = api_key
    if settings.api_base.strip() and provider in ("ollama", "custom"):
        validated_base = await asyncio.to_thread(
            _validate_api_base, settings.api_base.strip(), provider == "ollama"
        )
        if validated_base:
            kwargs["api_base"] = validated_base

    return kwargs


def _is_exc(exc: Exception, litellm_mod: Any, *names: str) -> bool:
    for name in names:
        exc_cls = getattr(litellm_mod, name, None)
        if isinstance(exc_cls, type) and issubclass(exc_cls, BaseException):
            if isinstance(exc, exc_cls):
                return True
        if type(exc).__name__ == name:
            return True
    return False


def _format_litellm_error(exc: Exception, litellm_mod: Any) -> str:
    if _is_exc(exc, litellm_mod, "AuthenticationError"):
        return "API 키가 유효하지 않거나 인증에 실패했습니다. 설정에서 API 키를 확인해 주세요."
    if _is_exc(exc, litellm_mod, "PermissionDeniedError"):
        return "해당 모델 또는 API에 접근할 권한이 없습니다. 계정 권한과 요금제를 확인해 주세요."
    if _is_exc(exc, litellm_mod, "RateLimitError"):
        return "요청 한도(Rate Limit)를 초과했습니다. 잠시 후 다시 시도하거나 할당량을 확인해 주세요."
    if _is_exc(exc, litellm_mod, "NotFoundError"):
        return "요청한 모델을 찾을 수 없습니다. 설정에서 모델 이름이 올바른지 확인해 주세요."
    if _is_exc(exc, litellm_mod, "ContextWindowExceededError"):
        return "입력 내용이 모델의 최대 컨텍스트 길이를 초과했습니다. 대화 기록이나 노트 길이를 줄여 주세요."
    if _is_exc(exc, litellm_mod, "BadRequestError"):
        return "잘못된 요청입니다. 모델 이름이나 파라미터 설정을 확인해 주세요."
    if isinstance(exc, (asyncio.TimeoutError, TimeoutError, httpx.TimeoutException)) or _is_exc(
        exc, litellm_mod, "Timeout", "APITimeoutError"
    ):
        return "AI 응답 시간이 초과되었습니다(60초). 네트워크 상태를 확인하거나 잠시 후 다시 시도해 주세요."
    if _is_exc(exc, litellm_mod, "APIConnectionError", "ServiceUnavailableError"):
        return "AI 서버에 연결할 수 없습니다. 네트워크 연결 또는 Base URL 설정을 확인해 주세요."
    return f"AI 응답 생성 중 오류가 발생했습니다 ({type(exc).__name__})."


async def _close_stream_response(response: Any) -> None:
    if response is None:
        return
    aclose = getattr(response, "aclose", None)
    if callable(aclose):
        with suppress(Exception):
            await aclose()
        return
    close = getattr(response, "close", None)
    if callable(close):
        with suppress(Exception):
            close()


async def _stream_completion(
    messages: List[dict],
    llm_kwargs: dict,
    request: Request,
) -> AsyncGenerator[str, None]:
    litellm_mod: Any = None
    response: Any = None
    async with _sse_semaphore:
        try:
            if await request.is_disconnected():
                return

            litellm_mod = await get_litellm()
            if await request.is_disconnected():
                return

            response = await litellm_mod.acompletion(
                messages=messages,
                stream=True,
                timeout=60,
                num_retries=2,
                **llm_kwargs,
            )
            async for chunk in response:
                if await request.is_disconnected():
                    await _close_stream_response(response)
                    return
                delta = ""
                choices = getattr(chunk, "choices", None)
                if choices and len(choices) > 0:
                    delta_obj = getattr(choices[0], "delta", None)
                    if delta_obj is not None:
                        delta = getattr(delta_obj, "content", None) or ""
                if delta:
                    yield _sse_event({"type": "delta", "content": delta})
            yield _sse_event({"type": "done"})
        except asyncio.CancelledError:
            await _close_stream_response(response)
            raise
        except Exception as exc:
            await _close_stream_response(response)
            message = _format_litellm_error(exc, litellm_mod)
            yield _sse_event({"type": "error", "message": message})


@asynccontextmanager
async def _get_http_client(request: Request) -> AsyncGenerator[httpx.AsyncClient, None]:
    shared_client = getattr(request.app.state, "http_client", None)
    if shared_client is not None:
        yield shared_client
        return
    async with httpx.AsyncClient(
        timeout=httpx.Timeout(15.0, connect=5.0),
        limits=httpx.Limits(max_keepalive_connections=20, max_connections=50),
        follow_redirects=False,
    ) as client:
        yield client


@router.get("/settings")
def read_settings():
    settings = load_settings()
    return get_public_settings(settings)


@router.put("/settings")
async def update_settings(req: SettingsUpdate):
    settings = load_settings()
    next_provider = req.provider.strip() if req.provider is not None else settings.provider
    if req.provider is not None:
        settings.provider = next_provider
    if req.model is not None:
        settings.model = req.model.strip()
    if next_provider not in ("ollama", "custom"):
        settings.api_base = ""
    elif req.api_base is not None:
        cleaned_base = req.api_base.strip()
        if cleaned_base:
            cleaned_base = await asyncio.to_thread(
                _validate_api_base, cleaned_base, next_provider == "ollama"
            )
        settings.api_base = cleaned_base
    if req.notes_dir is not None and req.notes_dir.strip():
        try:
            validated_dir = validate_notes_dir(req.notes_dir.strip())
            settings.notes_dir = str(validated_dir)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
    if req.system_prompt is not None:
        settings.system_prompt = req.system_prompt
    if req.api_keys is not None:
        for key_name, key_val in req.api_keys.items():
            if key_val is None:
                continue
            existing = settings.api_keys.get(key_name, "")
            # Skip only if caller echoed back the exact masked value
            if existing and key_val == mask_key(existing):
                continue
            settings.api_keys[key_name] = key_val.strip()

    saved = save_settings(settings)
    return get_public_settings(saved)


class FetchModelsRequest(BaseModel):
    provider: str = Field(..., min_length=1, max_length=64)
    api_key: Optional[str] = Field(default=None, max_length=500)
    api_base: Optional[str] = Field(default=None, max_length=500)


@router.post("/models/fetch")
async def fetch_live_models(req: FetchModelsRequest, request: Request):
    settings = load_settings()
    provider = req.provider.strip().lower()
    raw_key = (req.api_key or "").strip()
    saved_key = settings.api_keys.get(provider, "").strip()

    req_base = (req.api_base or "").strip().rstrip("/")
    saved_base = (settings.api_base or "").strip().rstrip("/")

    # Never send a saved API key to an arbitrary caller-supplied api_base
    if provider == "custom" and req_base and req_base != saved_base and not raw_key:
        raise HTTPException(
            status_code=400,
            detail="새 Base URL로 조회할 때는 API 키를 직접 입력해 주세요.",
        )

    if raw_key and raw_key != mask_key(saved_key):
        api_key = raw_key
    else:
        api_key = saved_key

    if provider != "ollama" and not api_key:
        raise HTTPException(
            status_code=400,
            detail=f"'{provider}' API 키를 먼저 입력한 뒤 목록을 불러와 주세요.",
        )

    models: List[str] = []
    try:
        async with _get_http_client(request) as client:
            if provider == "gemini":
                resp = await client.get(
                    "https://generativelanguage.googleapis.com/v1beta/models?pageSize=100",
                    headers={"x-goog-api-key": api_key},
                )
                resp.raise_for_status()
                data = resp.json()
                for item in data.get("models", []):
                    methods = item.get("supportedGenerationMethods", [])
                    if "generateContent" not in methods:
                        continue
                    raw_name = item.get("name", "")
                    short_name = raw_name.replace("models/", "", 1)
                    if short_name:
                        models.append(f"gemini/{short_name}")
                models.sort(reverse=True)

            elif provider == "openai":
                # Always pin OpenAI live model lookup to official endpoint
                resp = await client.get(
                    "https://api.openai.com/v1/models",
                    headers={"Authorization": f"Bearer {api_key}"},
                )
                resp.raise_for_status()
                data = resp.json()
                for item in data.get("data", []):
                    mid = item.get("id", "")
                    if mid and not any(
                        skip in mid for skip in ("embedding", "whisper", "tts", "dall-e", "moderation")
                    ):
                        models.append(f"openai/{mid}")
                models.sort(reverse=True)

            elif provider == "anthropic":
                resp = await client.get(
                    "https://api.anthropic.com/v1/models",
                    headers={
                        "x-api-key": api_key,
                        "anthropic-version": "2023-06-01",
                    },
                )
                resp.raise_for_status()
                data = resp.json()
                for item in data.get("data", []):
                    mid = item.get("id", "")
                    if mid:
                        models.append(f"anthropic/{mid}")

            elif provider == "openrouter":
                resp = await client.get(
                    "https://openrouter.ai/api/v1/models",
                    headers={"Authorization": f"Bearer {api_key}"},
                )
                resp.raise_for_status()
                data = resp.json()
                for item in data.get("data", []):
                    mid = item.get("id", "")
                    if mid:
                        models.append(f"openrouter/{mid}")

            elif provider == "ollama":
                base = await asyncio.to_thread(
                    _validate_api_base,
                    req_base or saved_base or "http://localhost:11434",
                    True,
                )
                resp = await client.get(f"{base}/api/tags")
                resp.raise_for_status()
                data = resp.json()
                for item in data.get("models", []):
                    mid = item.get("name", "")
                    if mid:
                        models.append(f"ollama/{mid}")

            elif provider == "custom":
                base = await asyncio.to_thread(
                    _validate_api_base, req_base or saved_base, False
                )
                if not base:
                    raise HTTPException(status_code=400, detail="Custom 제공자는 Base URL이 필요합니다.")
                headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
                resp = await client.get(f"{base}/models", headers=headers)
                resp.raise_for_status()
                data = resp.json()
                for item in data.get("data", []):
                    mid = item.get("id", "")
                    if mid:
                        models.append(mid)
            else:
                raise HTTPException(status_code=400, detail="지원하지 않는 제공자입니다.")
    except HTTPException:
        raise
    except httpx.HTTPStatusError as exc:
        status_code = exc.response.status_code
        if status_code in (401, 403):
            raise HTTPException(status_code=502, detail="API 키 인증에 실패했습니다. 키를 확인해 주세요.")
        raise HTTPException(status_code=502, detail=f"모델 목록 조회 실패 (HTTP {status_code}).")
    except httpx.TimeoutException:
        raise HTTPException(status_code=504, detail="모델 목록 조회 시간이 초과되었습니다.")
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"모델 목록 조회 실패 ({type(exc).__name__}).")

    return {"provider": provider, "models": models}


@router.post("/chat/stream")
async def chat_stream(req: ChatStreamRequest, request: Request):
    settings = load_settings()
    llm_kwargs = await _build_litellm_kwargs(req.model)

    system_content = settings.system_prompt
    if req.note_context and req.note_context.strip():
        excerpt = req.note_context[:8000]
        title = req.note_title or "현재 노트"
        system_content += (
            f"\n\n[사용자가 현재 보고 있는 마크다운 노트: {title}]\n"
            f"```markdown\n{excerpt}\n```\n"
            "필요 시 이 노트의 맥락을 참고하여 답변해 주세요."
        )

    messages = [{"role": "system", "content": system_content}]
    for msg in req.messages:
        messages.append({"role": msg.role, "content": msg.content})

    return StreamingResponse(
        _stream_completion(messages, llm_kwargs, request),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/chat/followup/stream")
async def followup_stream(req: FollowUpStreamRequest, request: Request):
    llm_kwargs = await _build_litellm_kwargs(req.model)

    if req.insert_mode == "footnote":
        style_guide = (
            "이 답변은 마크다운 문서의 각주(주석)로 삽입될 예정입니다. "
            "핵심 개념과 의미를 2~4문장 이내로 간결하고 명확하게 설명해 주세요. "
            "불필요한 인사말이나 제목(#) 없이 본문 설명만 바로 작성해 주세요."
        )
    else:
        style_guide = (
            "이 답변은 마크다운 문서에서 선택한 문단 바로 아래에 보충 설명으로 삽입될 예정입니다. "
            "불필요한 인사말 없이 핵심 내용을 깔끔한 마크다운(요약, 예시, 필요시 코드/표)으로 정리해 주세요."
        )

    system_prompt = (
        "당신은 사용자의 마크다운 학습 노트를 보강해 주는 전문 튜터입니다. "
        f"{style_guide}"
    )

    user_prompt = (
        f"노트 제목: {req.note_title or '제목 없음'}\n\n"
        f"[선택한 단어/문장]\n{req.selected_text}\n\n"
        f"[주변 문맥]\n{req.surrounding_context[:2500]}\n\n"
        f"[추가 질문]\n{req.question}"
    )

    messages = [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": user_prompt},
    ]

    return StreamingResponse(
        _stream_completion(messages, llm_kwargs, request),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
