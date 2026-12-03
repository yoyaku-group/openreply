import { NextResponse } from "next/server";
import {
  ConversationIdentityError,
  PermissionError,
  RateLimitError,
  TokenExpiredError,
} from "@/lib/meta/client";

export function inboxReadError(error: unknown) {
  if (error instanceof RateLimitError) {
    return NextResponse.json(
      { success: false, code: "META_RATE_LIMIT", metaCode: error.code, error: "Meta rate limit reached. Try again later." },
      { status: 429 },
    );
  }
  if (error instanceof ConversationIdentityError) {
    return NextResponse.json({ success: false, code: "UNVERIFIED_PARTICIPANTS", error: error.message }, { status: 409 });
  }
  if (error instanceof PermissionError || error instanceof TokenExpiredError) {
    return NextResponse.json(
      { success: false, code: "META_ACCESS_UNAVAILABLE", error: "Meta did not grant access to this conversation." },
      { status: 403 },
    );
  }
  return NextResponse.json(
    { success: false, code: "META_READ_FAILED", error: "Could not read conversation data from Meta." },
    { status: 502 },
  );
}
