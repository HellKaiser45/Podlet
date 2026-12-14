"""Tests for ``POST /generate/stream`` (generic media generation).

Run with:  cd artifacts/Podlet/agent_core_py && ../../venv/bin/python -m unittest test_generate -v

The route is provider-agnostic, so these tests never touch a provider: the
litellm functions on ``core.litellm`` are mocked, and the video poll delay is
removed by patching ``asyncio.sleep`` on ``core``. A FastAPI app is built
locally with only ``generation_router`` so ``main.py`` is not dragged in.
"""

import base64
import json
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

from fastapi import FastAPI
from fastapi.testclient import TestClient

import core


def _client() -> TestClient:
    app = FastAPI()
    app.include_router(core.generation_router)
    return TestClient(app)


def _parse_sse(text: str) -> list:
    """Split an SSE body into parsed events, keeping ``[DONE]`` as a sentinel."""
    events = []
    for block in text.split("\n\n"):
        block = block.strip()
        if not block or block.startswith(":"):
            continue  # keep-alive / comment frames
        for line in block.splitlines():
            if line.startswith("data: "):
                payload = line[len("data: "):]
                events.append("[DONE]" if payload == "[DONE]" else json.loads(payload))
    return events


def _image_response(b64_json=None, url=None, output_format=None):
    image = SimpleNamespace(b64_json=b64_json, url=url)
    return SimpleNamespace(data=[image], output_format=output_format)


class GenerateTestsBase(unittest.TestCase):
    def setUp(self):
        self.client = _client()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

        # Video polling must not actually wait.
        async def _no_sleep(_delay):
            return None

        self._sleep_patcher = mock.patch.object(core.asyncio, "sleep", _no_sleep)
        self._sleep_patcher.start()
        self.addCleanup(self._sleep_patcher.stop)

    def _out(self, name="out.bin"):
        return os.path.join(self.tmp.name, name)

    def _post(self, **overrides):
        body = {
            "kind": "image",
            "provider": "openai",
            "model": "some-model",
            "prompt": "a cat",
            "out_path": self._out(),
        }
        body.update(overrides)
        return self.client.post("/generate/stream", json=body)

    def _read(self, path=None):
        with open(path or self._out(), "rb") as fh:
            return fh.read()


class ImageTests(GenerateTestsBase):
    def test_b64_json_writes_decoded_bytes(self):
        png = b"\x89PNG\r\n\x1a\n" + b"payload"
        b64 = base64.b64encode(png).decode()
        fake = mock.AsyncMock(return_value=_image_response(b64_json=b64))
        with mock.patch.object(core.litellm, "aimage_generation", fake):
            res = self._post()

        self.assertEqual(res.status_code, 200)
        events = _parse_sse(res.text)
        self.assertEqual(events[-1], "[DONE]")
        done = [e for e in events if e != "[DONE]" and e["type"] == "done"][0]
        self.assertEqual(done["mime"], "image/png")
        self.assertEqual(done["bytes"], len(png))
        self.assertEqual(self._read(), png)

    def test_url_downloads_and_uses_content_type(self):
        webp = b"RIFF\x00\x00\x00\x00WEBPstuff"
        fake = mock.AsyncMock(return_value=_image_response(url="http://cdn/x"))
        download = mock.AsyncMock(return_value=(webp, "image/webp"))
        with mock.patch.object(core.litellm, "aimage_generation", fake), mock.patch.object(
            core, "_download_bytes", download
        ):
            res = self._post()

        events = _parse_sse(res.text)
        stages = [e["stage"] for e in events if e != "[DONE]" and e["type"] == "stage"]
        self.assertIn("downloading", stages)
        done = [e for e in events if e != "[DONE]" and e["type"] == "done"][0]
        self.assertEqual(done["mime"], "image/webp")
        self.assertEqual(self._read(), webp)
        download.assert_awaited_once_with("http://cdn/x")

    def test_reference_uses_edit_not_generation(self):
        ref = self._out("ref.png")
        edit = mock.AsyncMock(return_value=_image_response(b64_json=base64.b64encode(b"J").decode()))
        generate = mock.AsyncMock()
        with mock.patch.object(core.litellm, "aimage_edit", edit), mock.patch.object(
            core.litellm, "aimage_generation", generate
        ):
            res = self._post(references=[ref])

        self.assertEqual(res.status_code, 200)
        generate.assert_not_called()
        edit.assert_awaited_once()
        _, kwargs = edit.call_args
        self.assertEqual(kwargs["image"], [ref])

    def test_provider_stays_in_the_model_string_only(self):
        """No provider branching: same call shape, provider only in the model."""
        fake = mock.AsyncMock(return_value=_image_response(b64_json=base64.b64encode(b"J").decode()))
        with mock.patch.object(core.litellm, "aimage_generation", fake):
            self._post(provider="openai", model="m")
            self._post(provider="fakeprovider", model="m")

        self.assertEqual(fake.await_count, 2)
        (args1, kwargs1), (args2, kwargs2) = fake.await_args_list
        self.assertEqual(kwargs1["model"], "openai/m")
        self.assertEqual(kwargs2["model"], "fakeprovider/m")
        without_model = lambda kw: {k: v for k, v in kw.items() if k != "model"}
        self.assertEqual(without_model(kwargs1), without_model(kwargs2))

    def test_generation_passes_prompt_and_model_as_keywords(self):
        """litellm 1.113.1 reads args[0] as the model in aimage_generation."""
        calls = []

        async def fake_generation(*args, **kwargs):
            calls.append((args, kwargs))
            return _image_response(b64_json=base64.b64encode(b"J").decode())

        with mock.patch.object(core.litellm, "aimage_generation", fake_generation):
            res = self._post(provider="openai", model="gpt-image-1")

        self.assertEqual(res.status_code, 200)
        self.assertEqual(len(calls), 1)
        args, kwargs = calls[0]
        self.assertEqual(args, ())
        self.assertEqual(kwargs["prompt"], "a cat")
        self.assertEqual(kwargs["model"], "openai/gpt-image-1")


class SpeechTests(GenerateTestsBase):
    def test_speech_writes_bytes_and_mime_from_header(self):
        audio = b"RIFFwavdata"
        fake = mock.AsyncMock(
            return_value=SimpleNamespace(
                content=audio, headers={"content-type": "audio/wav; rate=24000"}
            )
        )
        with mock.patch.object(core.litellm, "aspeech", fake):
            res = self._post(kind="speech", voice="alloy")

        events = _parse_sse(res.text)
        done = [e for e in events if e != "[DONE]" and e["type"] == "done"][0]
        self.assertEqual(done["mime"], "audio/wav")
        self.assertEqual(self._read(), audio)
        _, kwargs = fake.await_args
        self.assertEqual(kwargs["voice"], "alloy")


class VideoTests(GenerateTestsBase):
    def test_poll_to_completion_and_download(self):
        video = b"MP4BYTES"
        generate = mock.AsyncMock(return_value=SimpleNamespace(id="vid_1", status="queued"))
        status = mock.AsyncMock(
            side_effect=[
                SimpleNamespace(status="processing", progress=None),
                SimpleNamespace(status="completed", progress=100),
            ]
        )
        content = mock.AsyncMock(return_value=video)
        with mock.patch.object(core.litellm, "avideo_generation", generate), mock.patch.object(
            core.litellm, "avideo_status", status
        ), mock.patch.object(core.litellm, "avideo_content", content):
            res = self._post(kind="video")

        events = _parse_sse(res.text)
        stages = [e["stage"] for e in events if e != "[DONE]" and e["type"] == "stage"]
        self.assertEqual(stages, ["submitted", "rendering", "downloading"])
        done = [e for e in events if e != "[DONE]" and e["type"] == "done"][0]
        self.assertEqual(done["mime"], "video/mp4")
        self.assertEqual(self._read(), video)
        self.assertEqual(events[-1], "[DONE]")

        rendering = [
            e for e in events if e != "[DONE]" and e.get("stage") == "rendering"
        ][0]
        self.assertEqual(rendering["job_id"], "vid_1")
        self.assertEqual(rendering["provider_status"], "processing")
        self.assertIsNone(rendering["pct"])

    def test_provider_failure_status_becomes_error_frame(self):
        generate = mock.AsyncMock(return_value=SimpleNamespace(id="vid_2", status="queued"))
        status = mock.AsyncMock(
            return_value=SimpleNamespace(
                status="failed", error={"message": "provider exploded"}
            )
        )
        with mock.patch.object(core.litellm, "avideo_generation", generate), mock.patch.object(
            core.litellm, "avideo_status", status
        ):
            res = self._post(kind="video")

        events = _parse_sse(res.text)
        errors = [e for e in events if e != "[DONE]" and e["type"] == "error"]
        self.assertEqual(len(errors), 1)
        self.assertIn("provider exploded", errors[0]["message"])
        self.assertFalse(
            any(e != "[DONE]" and e.get("type") == "done" for e in events)
        )
        self.assertEqual(events[-1], "[DONE]")


class ErrorAndEscapeHatchTests(GenerateTestsBase):
    def test_litellm_error_is_reported_verbatim(self):
        fake = mock.AsyncMock(side_effect=RuntimeError("unsupported by provider"))
        with mock.patch.object(core.litellm, "aimage_generation", fake):
            res = self._post()

        events = _parse_sse(res.text)
        errors = [e for e in events if e != "[DONE]" and e["type"] == "error"]
        self.assertEqual(len(errors), 1)
        self.assertIn("unsupported by provider", errors[0]["message"])
        self.assertEqual(errors[0]["error_type"], "RuntimeError")
        self.assertEqual(events[-1], "[DONE]")

    def test_reserved_request_body_key_is_dropped(self):
        fake = mock.AsyncMock(return_value=_image_response(b64_json=base64.b64encode(b"J").decode()))
        with mock.patch.object(core.litellm, "aimage_generation", fake):
            self._post(request_body={"api_key": "leak", "seed": 7})

        _, kwargs = fake.await_args
        self.assertNotIn("api_key", kwargs)
        self.assertEqual(kwargs["seed"], 7)


if __name__ == "__main__":
    unittest.main()
