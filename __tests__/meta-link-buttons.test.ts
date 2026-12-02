import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The wire payload for a three-button DM. `lib/meta/client.ts` is the last
 * place a campaign's buttons exist as data, so this is where "three buttons,
 * in order, titles cut at 20" is provable without touching Instagram.
 */

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubEnv("META_GRAPH_API_VERSION", "v22.0");
  vi.stubEnv("INSTAGRAM_APP_ID", "app-id");
  vi.stubEnv("INSTAGRAM_APP_SECRET", "app-secret");
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify({ recipient_id: "ig_user", message_id: "m_1" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  );
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function sentBody() {
  return JSON.parse(fetchMock.mock.calls[0][1].body as string);
}

function buttons() {
  return sentBody().message.attachment.payload.buttons;
}

describe("three-button DM payload", () => {
  it("sends the three web_url buttons in campaign order", async () => {
    const { sendPrivateReplyWithLinkButton } = await import("@/lib/meta/client");

    await sendPrivateReplyWithLinkButton(
      "token",
      "ig_account",
      "comment_1",
      "Here you go:",
      [
        { title: "Get my PAYDAY", url: "https://t.example/r/aaa" },
        { title: "Offer a PAYDAY", url: "https://t.example/r/bbb" },
        { title: "Browse records", url: "https://t.example/r/ccc" },
      ]
    );

    expect(buttons()).toEqual([
      { type: "web_url", url: "https://t.example/r/aaa", title: "Get my PAYDAY" },
      { type: "web_url", url: "https://t.example/r/bbb", title: "Offer a PAYDAY" },
      { type: "web_url", url: "https://t.example/r/ccc", title: "Browse records" },
    ]);
  });

  it("cuts every title at Meta's 20 characters", async () => {
    const { sendDirectMessageWithLinkButton } = await import("@/lib/meta/client");

    await sendDirectMessageWithLinkButton("token", "ig_account", "ig_user", "Here:", [
      { title: "Get my PAYDAY vinyl edition", url: "https://t.example/r/aaa" },
      { title: "Offer a PAYDAY to a friend", url: "https://t.example/r/bbb" },
      { title: "Browse every record we have", url: "https://t.example/r/ccc" },
    ]);

    const titles = buttons().map((b: { title: string }) => b.title);
    expect(titles).toEqual([
      "Get my PAYDAY vinyl ",
      "Offer a PAYDAY to a ",
      "Browse every record ",
    ]);
    for (const title of titles) expect(title).toHaveLength(20);
  });

  it("never sends a fourth button", async () => {
    const { sendDirectMessageWithLinkButton } = await import("@/lib/meta/client");

    await sendDirectMessageWithLinkButton("token", "ig_account", "ig_user", "Here:", [
      { title: "One", url: "https://t.example/r/1" },
      { title: "Two", url: "https://t.example/r/2" },
      { title: "Three", url: "https://t.example/r/3" },
      { title: "Four", url: "https://t.example/r/4" },
    ]);

    expect(buttons()).toHaveLength(3);
  });

  it("sends exactly today's payload for the two buttons a campaign can already have", async () => {
    const { sendPrivateReplyWithLinkButton } = await import("@/lib/meta/client");

    await sendPrivateReplyWithLinkButton(
      "token",
      "ig_account",
      "comment_1",
      "Here you go:",
      [
        { title: "Get my PAYDAY", url: "https://t.example/r/aaa" },
        { title: "Offer a PAYDAY", url: "https://t.example/r/bbb" },
      ]
    );

    // Byte for byte what this call built before the third slot existed.
    expect(JSON.stringify(sentBody())).toBe(
      JSON.stringify({
        recipient: { comment_id: "comment_1" },
        message: {
          attachment: {
            type: "template",
            payload: {
              template_type: "button",
              text: "Here you go:",
              buttons: [
                {
                  type: "web_url",
                  url: "https://t.example/r/aaa",
                  title: "Get my PAYDAY",
                },
                {
                  type: "web_url",
                  url: "https://t.example/r/bbb",
                  title: "Offer a PAYDAY",
                },
              ],
            },
          },
        },
      })
    );
  });
});
