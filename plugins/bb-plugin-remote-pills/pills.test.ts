import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildThreadPath,
  formatHostLabel,
  formatThreadMentionLabel,
  isRawUrlLabel,
  isResolvableThreadId,
  parseInlineThreadMention,
  parseRemoteThreadUrl,
} from "./pills.ts";

describe("parseRemoteThreadUrl", () => {
  const localOrigin = "http://127.0.0.1:38886";

  it("parses getbb.app project thread URLs into compact handle + threadId", () => {
    const parsed = parseRemoteThreadUrl(
      "https://work.getbb.app/projects/proj_demo01/threads/thr_demo01",
      localOrigin,
    );
    assert.deepEqual(parsed, {
      hostLabel: "work",
      threadId: "thr_demo01",
      projectId: "proj_demo01",
      messageSeq: null,
      compactLabel: "work · thr_demo01",
      href: "https://work.getbb.app/projects/proj_demo01/threads/thr_demo01",
    });
  });

  it("extracts #msg=<seq> fragment when present", () => {
    const parsed = parseRemoteThreadUrl(
      "https://work.getbb.app/projects/proj_demo01/threads/thr_demo01#msg=42",
      localOrigin,
    );
    assert.equal(parsed?.messageSeq, "42");
    assert.equal(parsed?.compactLabel, "work · thr_demo01 · #42");
  });

  it("supports bare /threads/thr_<id> URLs on remote hosts", () => {
    const parsed = parseRemoteThreadUrl(
      "https://staging.getbb.app/threads/thr_abc123",
      localOrigin,
    );
    assert.equal(parsed?.projectId, null);
    assert.equal(parsed?.threadId, "thr_abc123");
    assert.equal(parsed?.compactLabel, "staging · thr_abc123");
  });

  it("supports custom VPN / tunnel hosts and ports", () => {
    const parsed = parseRemoteThreadUrl(
      "http://127.0.0.1:38887/projects/proj_abc/threads/thr_xyz",
      localOrigin,
    );
    assert.equal(parsed?.hostLabel, "127.0.0.1:38887");
    assert.equal(parsed?.compactLabel, "127.0.0.1:38887 · thr_xyz");
    assert.equal(formatHostLabel(new URL("https://bb.internal/threads/thr_xyz")), "bb.internal");
  });

  it("ignores same-origin links, non-http schemes, and non-thread URLs", () => {
    assert.equal(
      parseRemoteThreadUrl("http://127.0.0.1:38886/projects/proj_1/threads/thr_1", localOrigin),
      null,
    );
    assert.equal(parseRemoteThreadUrl("javascript:alert(1)", localOrigin), null);
    assert.equal(parseRemoteThreadUrl("https://github.com/get-bb/bb", localOrigin), null);
  });

  it("detects raw URL text vs human labels", () => {
    assert.equal(isRawUrlLabel("https://work.getbb.app/projects/proj_1/threads/thr_1"), true);
    assert.equal(isRawUrlLabel("  http://127.0.0.1:38887/threads/thr_1 "), true);
    assert.equal(isRawUrlLabel("work · thr_1"), false);
  });
});

describe("parseInlineThreadMention", () => {
  it("matches exact @thread:thr_<id> and trims surrounding whitespace", () => {
    assert.deepEqual(parseInlineThreadMention("@thread:thr_demo01"), {
      threadId: "thr_demo01",
      messageSeq: null,
    });
    assert.deepEqual(parseInlineThreadMention("  @thread:thr_demo02 \n"), {
      threadId: "thr_demo02",
      messageSeq: null,
    });
  });

  it("matches exact #msg=0 and #msg=42 fragments", () => {
    assert.deepEqual(parseInlineThreadMention("@thread:thr_demo01#msg=42"), {
      threadId: "thr_demo01",
      messageSeq: "42",
    });
    assert.deepEqual(parseInlineThreadMention(" @thread:thr_demo02#msg=0 "), {
      threadId: "thr_demo02",
      messageSeq: "0",
    });
  });

  it("rejects partial matches and extra surrounding text", () => {
    assert.equal(parseInlineThreadMention("see @thread:thr_demo01"), null);
    assert.equal(parseInlineThreadMention("@thread:thr_demo01 tail"), null);
    assert.equal(parseInlineThreadMention("bb thread log @thread:thr_demo01"), null);
  });

  it("rejects malformed thread IDs, leading zeros, and unexpected query/hash", () => {
    assert.equal(parseInlineThreadMention(""), null);
    assert.equal(parseInlineThreadMention("@thread:"), null);
    assert.equal(parseInlineThreadMention("@thread:thr_"), null);
    assert.equal(parseInlineThreadMention("@thread:proj_demo01"), null);
    assert.equal(parseInlineThreadMention("@thread:thr_demo01#msg=01"), null);
    assert.equal(parseInlineThreadMention("@thread:thr_demo01#msg="), null);
    assert.equal(parseInlineThreadMention("@thread:thr_demo01?q=1"), null);
    assert.equal(parseInlineThreadMention("@thread:thr_demo01#other"), null);
  });

  it("validates server resolvable thread ID schema", () => {
    assert.equal(isResolvableThreadId("thr_23456789ab"), true);
    assert.equal(isResolvableThreadId("thr_abcdefghjk"), true);
    assert.equal(isResolvableThreadId("thr_demo01"), false);
    assert.equal(isResolvableThreadId("thr_abc123"), false);
    assert.equal(isResolvableThreadId("thr_abcdefghij0"), false);
    assert.equal(isResolvableThreadId("thr_ABCDEFGHIJ"), false);
  });

  it("builds personal and project thread paths and mention labels", () => {
    assert.equal(
      buildThreadPath("proj_personal", "thr_demo01", null),
      "/threads/thr_demo01",
    );
    assert.equal(
      buildThreadPath("proj_personal", "thr_demo01", "42"),
      "/threads/thr_demo01#msg=42",
    );
    assert.equal(
      buildThreadPath("proj_demo01", "thr_demo02", null),
      "/projects/proj_demo01/threads/thr_demo02",
    );
    assert.equal(
      buildThreadPath("proj_demo01", "thr_demo02", "7"),
      "/projects/proj_demo01/threads/thr_demo02#msg=7",
    );
    assert.equal(formatThreadMentionLabel("Demo Thread", null), "Demo Thread");
    assert.equal(formatThreadMentionLabel("Demo Thread", "42"), "Demo Thread · #42");
  });
});
