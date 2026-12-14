"""Tests for ``POST /model_info`` (litellm-price-map model kind detection).

Run with:  cd artifacts/Podlet/agent_core_py && ../venv/bin/python -m unittest test_model_info -v

``litellm.get_model_info`` is the only source of truth, so it is mocked here;
nothing in this file touches the network or a provider. ``httpx`` is installed
by ``requirements.txt`` (via fastapi/openai), so FastAPI's TestClient is used
for the real request/response path.
"""

import unittest
from unittest import mock

from fastapi import FastAPI
from fastapi.testclient import TestClient

import core


def _client() -> TestClient:
    app = FastAPI()
    app.include_router(core.model_info_router)
    return TestClient(app)


class ModelInfoTests(unittest.TestCase):
    def setUp(self):
        self.client = _client()

    def _post(self, provider="openai", model="m"):
        return self.client.post(
            "/model_info",
            json={"provider": provider, "model": model, "base_url": None},
        )

    def _with_info(self, info):
        return mock.patch.object(core.litellm, "get_model_info", return_value=info)

    def test_unknown_model_is_null_kind_and_mode_with_http_200(self):
        with mock.patch.object(
            core.litellm,
            "get_model_info",
            side_effect=core.litellm.BadRequestError(
                "This model isn't mapped yet", model="m", llm_provider="openai"
            ),
        ):
            res = self._post(provider="acme", model="not-a-real-model")

        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json(), {"kind": None, "mode": None})

    def test_any_exception_is_swallowed_into_null(self):
        with mock.patch.object(
            core.litellm, "get_model_info", side_effect=RuntimeError("boom")
        ):
            res = self._post()

        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json(), {"kind": None, "mode": None})

    def test_chat_mode_is_known_but_has_no_kind(self):
        with self._with_info({"mode": "chat"}):
            res = self._post(model="gpt-4o")

        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json(), {"kind": None, "mode": "chat"})

    def test_generator_modes_map_to_their_kind(self):
        cases = {
            "image_generation": "image",
            "video_generation": "video",
            "audio_speech": "speech",
        }
        for mode, expected in cases.items():
            with self.subTest(mode=mode):
                with self._with_info({"mode": mode}):
                    res = self._post()
                self.assertEqual(res.status_code, 200)
                self.assertEqual(res.json(), {"kind": expected, "mode": mode})

    def test_unrelated_mode_echoes_the_mode_without_a_kind(self):
        with self._with_info({"mode": "embedding"}):
            res = self._post()

        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json(), {"kind": None, "mode": "embedding"})

    def test_lookup_mirrors_the_chat_call_convention(self):
        with self._with_info({"mode": "chat"}) as lookup:
            self._post(provider="dashscope", model="qwen3.8-max")

        lookup.assert_called_once_with(
            model="dashscope/qwen3.8-max", custom_llm_provider="dashscope"
        )

    def test_kind_by_mode_is_the_module_level_mapping(self):
        self.assertEqual(
            core.KIND_BY_MODE,
            {
                "image_generation": "image",
                "video_generation": "video",
                "audio_speech": "speech",
            },
        )


if __name__ == "__main__":
    unittest.main()
