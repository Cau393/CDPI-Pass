import { describe, it, expect } from "vitest";
import { certificateLambdaErrorResponse } from "../services/certificateLambdaService";

describe("certificateLambdaErrorResponse", () => {
  it("maps an IAM AccessDeniedException to 503 with the IAM hint", () => {
    const err = Object.assign(new Error("denied"), { name: "AccessDeniedException" });
    const r = certificateLambdaErrorResponse(err);
    expect(r.status).toBe(503);
    expect(r.body.error).toBe("PDF generation failed");
    expect(r.body.detail).toMatch(/lambda:InvokeFunction/);
  });

  it("maps a 'not authorized to perform: lambda:InvokeFunction' message to 503", () => {
    const r = certificateLambdaErrorResponse(
      new Error("User x is not authorized to perform: lambda:InvokeFunction on resource y"),
    );
    expect(r.status).toBe(503);
  });

  it("maps a missing AWS_LAMBDA_ARN to 500 with the original message", () => {
    const r = certificateLambdaErrorResponse(new Error("AWS_LAMBDA_ARN is not configured"));
    expect(r).toEqual({
      status: 500,
      body: { error: "PDF generation failed", detail: "AWS_LAMBDA_ARN is not configured" },
    });
  });

  it("maps anything else to 502 and stringifies non-Error values", () => {
    expect(certificateLambdaErrorResponse(new Error("boom")).status).toBe(502);
    const r = certificateLambdaErrorResponse("plain string");
    expect(r.status).toBe(502);
    expect(r.body.detail).toBe("plain string");
  });
});
