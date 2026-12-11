import json
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from typing import Literal, Optional, List

from core import (
    AgentConstructor,
    AgentRequest,
    LLMConfig,
    capabilities_router,
    generation_router,
    transcription_router,
)
from openai.types.chat import ChatCompletionFunctionTool

app = FastAPI()

app.include_router(capabilities_router)
app.include_router(generation_router)
app.include_router(transcription_router)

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
    tools: Optional[List[ChatCompletionFunctionTool]] = None
    temperature: Optional[float] = None
    base_url: Optional[str] = None
    api_key_name: Optional[str] = None
    reasoning_effort: Optional[Literal["low", "medium", "high", "none"]] = None
    response_format: Optional[dict] = None
    # Provider-executed tools to enable (web_search / code_interpreter).
    builtin_tools: Optional[dict[str, bool]] = None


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
        builtin_tools=req.builtin_tools,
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
            # We pass the history from the request to run_streaming
            async for item in agent.run_streaming(req.history):
                # LiteLLM's chunk is a Pydantic model; model_dump_json is standard
                # Provider-executed tools (web search) come through as plain
                # dicts describing the tool call rather than a model chunk, so
                # they are forwarded as their own SSE event for the UI.
                if isinstance(item, dict) and item.get("type") == "provider_tool":
                    yield f"data: {json.dumps(item)}\n\n"
                    continue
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
