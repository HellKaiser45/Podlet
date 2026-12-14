import asyncio
import json
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from typing import Literal, Optional, List, Union

from core import (
    AgentConstructor,
    AgentRequest,
    LLMConfig,
    generation_router,
    model_info_router,
    transcription_router,
)
from openai.types.chat import ChatCompletionFunctionTool

# Idle timeout guard: the gateway reads this stream with Bun's fetch, whose
# default idle timeout is 300s. A slow model (or a long provider wait before
# the first chunk) would otherwise kill a healthy stream, so a comment frame
# is emitted when nothing else goes out for this long.
KEEPALIVE_SECONDS = 15

app = FastAPI()

app.include_router(transcription_router)
app.include_router(model_info_router)
app.include_router(generation_router)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# Flattened request for the API endpoint
class WebChatRequest(BaseModel):
    provider: str
    model: str
    system_prompt: str
    history: List[dict]
    configpath: str = "./config"
    tools: Optional[List[Union[ChatCompletionFunctionTool, dict]]] = None
    temperature: Optional[float] = None
    base_url: Optional[str] = None
    api_key_name: Optional[str] = None
    reasoning_effort: Optional[Literal["low", "medium", "high", "none"]] = None
    response_format: Optional[dict] = None
    request_body: Optional[dict] = None


@app.post("/chat/stream")
async def chat_stream(req: WebChatRequest):
    # print(f"""
    # tools: {req.tools}
    #
    # """)
    # 1. Map the web request to our internal AgentRequest structure
    llm_config = LLMConfig(
        provider=req.provider,
        model=req.model,
        configpath=req.configpath,
        temperature=req.temperature,
        api_key_name=req.api_key_name,
        reasoning_effort=req.reasoning_effort,
        base_url=req.base_url,
        request_body=req.request_body,
    )

    agent_params = AgentRequest(
        system_prompt=req.system_prompt,
        history=req.history,
        tools=req.tools,
        response_format=req.response_format,
        config=llm_config,
    )

    # 2. Initialize the agent
    agent = AgentConstructor(parameters=agent_params)

    async def event_generator():
        try:
            # We pass the history from the request to run_streaming.
            # Each __anext__() is driven as a Task so a keep-alive frame can be
            # sent while it is still pending. wait_for() would be wrong here:
            # it cancels the pending await on timeout, aborting the litellm
            # call mid-flight.
            iterator = agent.run_streaming(req.history).__aiter__()
            while True:
                pending_item = asyncio.ensure_future(iterator.__anext__())
                while True:
                    done, _ = await asyncio.wait(
                        {pending_item}, timeout=KEEPALIVE_SECONDS
                    )
                    if done:
                        break
                    # SSE comment frame: ignored by the client's parser.
                    yield ": keep-alive\n\n"
                try:
                    item = pending_item.result()
                except StopAsyncIteration:
                    break
                # LiteLLM's chunk is a Pydantic model; model_dump_json is standard
                event_data = json.dumps({"type": "chunk", "chunk": item.model_dump()})
                yield f"data: {event_data}\n\n"

        except Exception as e:
            # Send the error as a JSON-formatted SSE event so the frontend can parse it
            error_data = json.dumps({
                "type": "error",
                "error": str(e),
                "error_type": type(e).__name__,
            })
            yield f"data: {error_data}\n\n"
        finally:
            # Standard SSE signal to notify the client the stream is finished
            yield "data: [DONE]\n\n"

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
