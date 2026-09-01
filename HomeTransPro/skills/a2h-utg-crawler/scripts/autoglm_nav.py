#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AutoGLM navigation wrapper for android-utg-crawler.

Thin facade over phone-agent (model autoglm-phone @ bigmodel) providing two
intents the crawl engine needs:

  navigate_to(breadcrumb)  -> bool   # drive the app to a known page
  dismiss_anomaly()        -> bool   # close a popup / ad and return to main flow

This is the ONLY navigation engine in this skill (decision: full AutoGLM, no
deterministic replay). The crawl engine may still try a free `press_back`
probe first; AutoGLM is invoked when that fails or for anomaly recovery.

Reuses the proven phone-agent monkey-patches and reached-judgement from the
hmos-ui-align reference skill.
"""

from __future__ import annotations

import math
import os
import re
import sys
import time as _time

if sys.platform == "win32":
    for _s in (sys.stdout, sys.stderr):
        if hasattr(_s, "reconfigure"):
            _s.reconfigure(encoding="utf-8", errors="replace")


# 安全约束：所有导航/消解 prompt 都追加，杜绝进入敏感流程
SAFETY_SUFFIX = (
    "严禁登录、严禁注册、严禁支付、严禁授权或绑定第三方账号、"
    "严禁输入任何个人信息或验证码。若目标需要上述操作，请直接回复'未找到'。"
)


def _apply_phone_agent_patches():
    """Monkey-patch known phone_agent bugs (idempotent)."""
    if getattr(_apply_phone_agent_patches, "_done", False):
        return
    _apply_phone_agent_patches._done = True

    # Patch: parse_action regex fallback when do() contains unescaped quotes
    import phone_agent.actions.handler as _handler
    if not getattr(_handler.parse_action, "_patched", False):
        _orig_parse = _handler.parse_action

        def _parse_action(response):
            try:
                return _orig_parse(response)
            except ValueError as e:
                if "Failed to parse do() action" in str(e):
                    m = re.search(
                        r'do\s*\(\s*action\s*=\s*"([^"]*)"\s*,\s*message\s*="(.*)"\s*\)\s*$',
                        response.strip(), re.DOTALL,
                    )
                    if m:
                        msg = m.group(2)
                        msg = (msg.replace("\\n", "\x0a").replace("\\t", "\x09")
                               .replace("\\r", "\x0d").replace('\\"', '"'))
                        return {"_metadata": "do", "action": m.group(1), "message": msg}
                raise

        _parse_action._patched = True
        _handler.parse_action = _parse_action

    # Patch: screenshot via exec-out (stdout) instead of screencap-to-file+pull.
    # Some emulators return rc=1 / a 0-byte file for `screencap -p /sdcard/x.png`
    # (file mode broken) while `exec-out screencap -p` (stdout pipe) works fine.
    # phone-agent's default get_screenshot uses the broken file+pull path, so
    # every screenshot becomes a black fallback and AutoGLM cannot see the screen.
    import phone_agent.adb.screenshot as _shot
    if not getattr(_shot.get_screenshot, "_patched", False):
        import base64 as _b64
        import subprocess as _sp
        from io import BytesIO as _BytesIO
        from PIL import Image as _Image

        def _get_screenshot(device_id=None, timeout: int = 10):
            prefix = ["adb", "-s", device_id] if device_id else ["adb"]
            try:
                result = _sp.run(prefix + ["exec-out", "screencap", "-p"],
                                 capture_output=True, timeout=timeout)
                data = result.stdout
                if not data or len(data) < 100:
                    return _shot._create_fallback_screenshot(is_sensitive=False)
                img = _Image.open(_BytesIO(data))
                width, height = img.size
                buffered = _BytesIO()
                img.save(buffered, format="PNG")
                b64 = _b64.b64encode(buffered.getvalue()).decode("utf-8")
                return _shot.Screenshot(base64_data=b64, width=width,
                                        height=height, is_sensitive=False)
            except Exception as e:
                print(f"Screenshot(exec-out) error: {e}")
                return _shot._create_fallback_screenshot(is_sensitive=False)

        _get_screenshot._patched = True
        _shot.get_screenshot = _get_screenshot
        # The agent resolves screenshots via device_factory -> phone_agent.adb
        # package namespace (adb/__init__.py does `from ...screenshot import
        # get_screenshot`). Repoint every binding that holds the old reference.
        for _modname in ("phone_agent.adb", "phone_agent.adb.device"):
            try:
                import importlib
                _m = importlib.import_module(_modname)
                if hasattr(_m, "get_screenshot"):
                    _m.get_screenshot = _get_screenshot
            except Exception:
                pass


def _judge_reached(msg: str) -> bool:
    if not msg:
        return False
    reached = ("已到达", "到达", "存在", "找到", "完成", "成功", "已确认", "已进入", "已打开", "已关闭")
    failed = ("未找到", "不存在", "无法找到", "无法到达", "没有", "失败", "未到达")
    first = msg.split("\n")[0]
    if any(k in first for k in failed):
        return False
    if any(k in first for k in reached):
        return True
    return False


class AutoGLMNavigator:
    def __init__(self, config: dict):
        _apply_phone_agent_patches()
        self.cfg = config
        app = config["app"]
        glm = config["autoglm"]
        self.app_name = app["app_name"]
        self.package = app["package"]
        self.device_type = config.get("device", {}).get("type", "adb")
        self.max_steps = int(glm.get("max_steps", 15))

        # phone-agent's adb helpers take `device_id` as a per-call argument and
        # default it to None, i.e. a BARE `adb shell ...` with no `-s`. With more
        # than one device/emulator attached, adb then writes "more than one
        # device/emulator" to stderr and returns EMPTY stdout, so
        # get_current_app() raises `ValueError: No output from dumpsys window`
        # and EVERY AutoGLM call fails — measured 22/22 failures with two
        # emulators online, while the crawler's own Adb wrapper (which does pass
        # -s) worked fine, making it look like a model/page problem rather than
        # device ambiguity.
        #
        # There is no global device_id setter in phone-agent to configure, so
        # pin the target through ANDROID_SERIAL: adb reads it natively, and
        # every subprocess phone-agent spawns inherits it. Only set when the
        # config names a serial, and don't clobber an existing value the user
        # exported deliberately.
        serial = config.get("device", {}).get("serial") or ""
        if serial and self.device_type != "hdc":
            if os.environ.get("ANDROID_SERIAL", "") != serial:
                os.environ["ANDROID_SERIAL"] = serial
                print(f"  [autoglm] pinned ANDROID_SERIAL={serial} "
                      f"(phone-agent's adb calls pass no -s)")

        from phone_agent.device_factory import set_device_type, DeviceType
        from phone_agent.model import ModelConfig

        # register app so phone-agent can launch it
        if self.device_type == "hdc":
            from phone_agent.config import apps_harmonyos as _apps
            _apps.APP_PACKAGES[self.app_name] = self.package
            _apps.APP_ABILITIES[self.package] = app.get("launch_activity") or "EntryAbility"
        else:
            from phone_agent.config import apps as _apps
            _apps.APP_PACKAGES[self.app_name] = self.package

        set_device_type(DeviceType.HDC if self.device_type == "hdc" else DeviceType.ADB)
        # AUTOGLM_API_KEY env var takes precedence over config.json's api_key —
        # lets a real credential live outside the (often shared/checked-in)
        # config file instead of in plain text. config.json ships with a
        # "<AUTOGLM_API_KEY>" placeholder; a literal, non-placeholder value
        # there still works (back-compat for a locally-edited config).
        api_key = os.environ.get("AUTOGLM_API_KEY") or glm.get("api_key", "")
        if not api_key or api_key == "<AUTOGLM_API_KEY>":
            raise RuntimeError(
                "No AutoGLM API key configured. Set the AUTOGLM_API_KEY "
                "environment variable, or replace the \"<AUTOGLM_API_KEY>\" "
                "placeholder in config.json's autoglm.api_key.")
        self._model_config = ModelConfig(
            base_url=glm["base_url"],
            api_key=api_key,
            model_name=glm["model_name"],
            temperature=float(glm.get("temperature", 0.1)),
        )
        self._agent = None
        self._agent_steps = 0  # step budget the cached agent was built with

    # E3: a step budget scaled to the path actually being walked.
    #
    # `max_steps` is a global ceiling (config default 15). It is spent per
    # agent.run(), and every step is a screenshot + upload + model inference
    # (~2-4 s). A 1-hop navigation that CANNOT succeed therefore burns the full
    # 15 steps before giving up — and failing nodes are exactly the ones that
    # get retried, so the waste compounds. Scaling the ceiling to the hop count
    # lets a hopeless short path fail fast while leaving genuinely long paths
    # (and vision-driven semantic search, which has no hop count) the full
    # budget. Never scales ABOVE the configured ceiling.
    _STEP_SLACK = 3  # taps that aren't path hops: dismissing a popup, scrolling

    def _steps_for_hops(self, hops: int) -> int:
        if hops <= 0:
            return self.max_steps
        # Apply the floor FIRST, then clamp to the ceiling — the configured
        # max_steps is an absolute upper bound, so a ceiling below the floor must
        # win (clamping in the other order would silently RAISE a deliberately
        # tiny budget from 3 to 4).
        return min(self.max_steps, max(4, hops + self._STEP_SLACK))

    # Budget for a semantic (vision-driven) search, scaled by how good the
    # ANCHOR is. `navigate_to_semantic` used to be the only nav call with no
    # per-call budget, so it always spent the full ceiling — including on a
    # phrase that cannot be found at all. Three tiers, weakest gets least:
    #   "anchor"   a real inbound-edge label whose SOURCE PAGE was reached, so
    #              the control genuinely renders somewhere we can get to.
    #   "identity" only the destination's own `expected.title_any` — a
    #              VERIFICATION token pressed into service as an anchor. It
    #              describes the page you land on, not a control you can touch
    #              on the way (a dialog's body text, a permission blurb).
    #   "derived"  a code name / humanised node id (`label_source:"code-name"`)
    #              — text that renders nowhere by construction.
    # This removes no node's chance of being reached: a search that was going to
    # fail still fails, just after 4 steps instead of 15. Measured waste on one
    # run: 19 full-ceiling sessions on phrases that render nowhere.
    _ANCHOR_STEPS = {"anchor": None, "identity": 6, "derived": 4}

    def _steps_for_anchor(self, tier: str) -> int | None:
        """Step ceiling for a semantic search with an anchor of `tier`.
        None = use the configured ceiling (unchanged behaviour)."""
        want = self._ANCHOR_STEPS.get(tier)
        if want is None:
            return None
        # Floor first, then clamp to the configured ceiling — same ordering trap
        # as _steps_for_hops: max_steps is an absolute bound, so a project that
        # configured a tiny ceiling must not have it raised here.
        return min(self.max_steps, max(1, want))

    def _agent_instance(self, max_steps: int | None = None):
        limit = int(max_steps or self.max_steps)
        # phone_agent bakes max_steps into AgentConfig at construction, so a
        # changed budget needs a fresh agent. Cache per budget rather than
        # rebuilding every call (construction is cheap but not free).
        if self._agent is None or self._agent_steps != limit:
            from phone_agent import PhoneAgent
            from phone_agent.agent import AgentConfig
            self._agent = PhoneAgent(
                model_config=self._model_config,
                agent_config=AgentConfig(max_steps=limit, verbose=True),
            )
            self._agent_steps = limit
        return self._agent

    def _run(self, prompt: str, max_steps: int | None = None) -> bool:
        agent = self._agent_instance(max_steps)
        try:
            result = agent.run(prompt)
            ok = _judge_reached(result)
        except Exception as exc:
            print(f"  [autoglm] run failed: {type(exc).__name__}: {exc}")
            ok = False
        finally:
            try:
                agent.reset()
            except Exception:
                pass
        return ok

    # -------------------------------------------------------------- #
    # Public intents
    # -------------------------------------------------------------- #
    def navigate_to(self, breadcrumb: str) -> bool:
        """
        Drive the app to a known page described by a '>'-joined breadcrumb of
        on-screen labels (computed from the UTG via shortest_path).
        Empty breadcrumb means 'go to app home'.

        The step budget is derived from the breadcrumb's own hop count (E3) —
        a '>'-joined chain has exactly one hop per segment, so no caller needs
        to pass it explicitly.

        Prefer navigate_operation() when a static_prior.operation_text() is
        available — it carries the ACTION for each hop (tap vs swipe-left/
        right/up/down vs no-gesture-needed) and an arrival confirmation per
        step, none of which a bare '>'-joined label chain can express. This
        method stays for callers with only a breadcrumb (no operation_text)
        and is otherwise a thin wrapper: `navigate_to(bc)` == `navigate_
        operation(self._breadcrumb_to_operation(bc))` in spirit, but kept
        separate rather than merged so a caller passing a raw breadcrumb
        never accidentally gets a swipe/arrival phrase it didn't ask for.
        """
        hops = 0
        if breadcrumb.strip():
            hops = len([s for s in breadcrumb.split(">") if s.strip()])
            prompt = (
                f"打开{self.app_name}，依次进入：{breadcrumb}。"
                "到达后回复'已到达'，无法到达回复'未找到'。"
                "提示：'更多'可能是三横或三点，'设置'可能是齿轮图标。"
                + SAFETY_SUFFIX
            )
        else:
            prompt = (
                f"打开{self.app_name}，回到应用首页。"
                "完成后回复'已到达'。" + SAFETY_SUFFIX
            )
        return self._run(prompt, self._steps_for_hops(hops))

    def navigate_operation(self, operation_text: str, hops: int = 0) -> bool:
        """
        Drive the app using a FULLY-FORMED natural-language operation
        sequence (from static_prior.operation_text()) — e.g. "打开Salt
        Player，点击「Player」，到达「Player」页面，向上滑动，到达「PlayQueueUI」页面。"
        Unlike navigate_to()'s bare label breadcrumb, this already encodes
        WHICH action each hop needs (a breadcrumb has no way to say "swipe
        up" vs "tap" — AutoGLM would just guess tap for every hop) and what
        arriving at each hop looks like, so AutoGLM can self-check progress
        hop-by-hop instead of only at the very end.

        Empty/blank operation_text means 'go to app home' (same convention
        as navigate_to's empty breadcrumb).
        """
        if operation_text.strip():
            prompt = (
                f"{operation_text}"
                "全部完成后回复'已到达'，中途无法继续则回复'未找到'。"
                "提示：'更多'可能是三横或三点，'设置'可能是齿轮图标。"
                # Stop the instant the target is on screen — do NOT tap Cancel /
                # 确定 / 返回 or dismiss it afterwards. AutoGLM otherwise likes to
                # "clean up" after a tap-X instruction by closing the dialog it
                # just opened, so the capture lands on the parent page and the
                # overlay is falsely recorded reached-then-gone. Generic.
                "重要：一旦目标页面/对话框出现在屏幕上，立即停止操作并回复'已到达'，"
                "不要再点击取消、确定、返回或任何按钮，保持该页面/弹窗处于打开状态。"
                + SAFETY_SUFFIX
            )
        else:
            prompt = (
                f"打开{self.app_name}，回到应用首页。"
                "完成后回复'已到达'。" + SAFETY_SUFFIX
            )
        return self._run(prompt, self._steps_for_hops(hops))

    def navigate_to_semantic(self, description: str,
                             anchor_tier: str = "anchor",
                             arrival: str | None = None) -> bool:
        """Navigate to a page by semantic description when no breadcrumb path
        is known (orphan nodes without static routes from home).

        `anchor_tier` scales the step budget (see `_steps_for_anchor`); the
        default keeps the previous full-ceiling behaviour for callers that do
        not classify their anchor.

        `arrival` is the DESTINATION's own identity text, which is a different
        property of a different string than `description`:

          description (anchor)  — visible and tappable BEFORE arriving; it
                                  renders on the SOURCE page
          arrival (token)       — renders ON the arrived page

        Without it, an inbound edge label had to stand in for both, so a
        two-step caller handing over a button label ('隐藏', '开始扫描') framed
        that BUTTON as the page to reach — the agent then hunted a page named
        after a control and could not confirm the real destination ('隐藏文件夹',
        '权限授权说明'). Naming both roles lets the agent act on the control and
        verify against the page. Default None keeps the previous wording exactly.
        """
        if arrival and arrival != description:
            goal = (f"在{self.app_name}中，找到并操作'{description}'，"
                    f"以进入「{arrival}」页面。"
                    f"'{description}'是入口控件的文字，「{arrival}」是目标页面上的文字，"
                    "两者通常不同，请以后者确认是否到达。")
        else:
            goal = f"在{self.app_name}中，找到并进入与'{description}'相关的功能页面。"
        prompt = (
            goal
            + "请搜索菜单、设置或其他入口。"
            "到达后回复'已到达'，无法到达回复'未找到'。"
            # Same overlay-preservation rule as navigate_operation: a semantic
            # target is often a title-less sheet/menu — don't dismiss it after
            # opening, or the capture misses it.
            "重要：目标一出现就停止并回复'已到达'，不要点击取消、返回或关闭它。"
            + SAFETY_SUFFIX
        )
        return self._run(prompt, self._steps_for_anchor(anchor_tier))

    def dismiss_anomaly(self) -> bool:
        """Close the current popup / ad / overlay and return to the app's main flow."""
        prompt = (
            f"当前{self.app_name}界面弹出了广告、弹窗或引导层。"
            "请关闭它并回到应用的正常主流程（可点击关闭、取消、跳过等按钮，或返回）。"
            "完成后回复'已关闭'。" + SAFETY_SUFFIX
        )
        return self._run(prompt)


if __name__ == "__main__":
    # Smoke test: import-only, no device calls.
    import argparse, json
    from pathlib import Path
    ap = argparse.ArgumentParser(description="AutoGLM navigator smoke test")
    ap.add_argument("--config", default=str(Path(__file__).resolve().parent.parent / "config.json"))
    ap.add_argument("--breadcrumb", default="")
    ap.add_argument("--dismiss", action="store_true")
    args = ap.parse_args()
    cfg = json.loads(Path(args.config).read_text(encoding="utf-8"))
    nav = AutoGLMNavigator(cfg)
    if args.dismiss:
        print("dismiss ->", nav.dismiss_anomaly())
    else:
        print("navigate ->", nav.navigate_to(args.breadcrumb))
