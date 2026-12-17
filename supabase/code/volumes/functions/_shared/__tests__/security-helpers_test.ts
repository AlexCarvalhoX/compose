import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { safeEqual, extractBearer, isBearerEqual } from "../safeEqual.ts";
import {
  DEFAULT_APP_ORIGIN,
  isAllowedOrigin,
  resolveAllowedOrigin,
  resolveAllowedRedirectUrl,
} from "../allowedOrigins.ts";

Deno.test("safeEqual: igualdade exata e rejeição de vazios/tamanhos distintos", () => {
  assertEquals(safeEqual("segredo-123", "segredo-123"), true);
  assertEquals(safeEqual("segredo-123", "segredo-124"), false);
  assertEquals(safeEqual("segredo-123", "segredo-1234"), false);
  assertEquals(safeEqual("", ""), false);
  assertEquals(safeEqual("abc", ""), false);
  assertEquals(safeEqual(null, "abc"), false);
  assertEquals(safeEqual(undefined, undefined), false);
});

Deno.test("isBearerEqual: exige Bearer exato sem aceitar substring (.includes)", () => {
  const okReq = new Request("https://example.com", {
    headers: { Authorization: "Bearer my-service-key" },
  });
  const prefixReq = new Request("https://example.com", {
    headers: { Authorization: "Bearer prefix-my-service-key-suffix" },
  });
  assertEquals(extractBearer(okReq), "my-service-key");
  assertEquals(isBearerEqual(okReq, "my-service-key"), true);
  assertEquals(isBearerEqual(prefixReq, "my-service-key"), false);
  assertEquals(isBearerEqual(okReq, ""), false);
});

Deno.test("allowedOrigins: aceita apenas domínios oficiais e bloqueia *.lovable.app genérico", () => {
  assertEquals(isAllowedOrigin("https://app-axia.com.br/configuracoes"), true);
  assertEquals(isAllowedOrigin("https://www.app-axia.com.br"), true);
  assertEquals(isAllowedOrigin("https://axiagestao.lovable.app"), true);
  assertEquals(isAllowedOrigin("https://evil.lovable.app"), false);
  assertEquals(isAllowedOrigin("https://evil.com"), false);
  assertEquals(isAllowedOrigin("javascript:alert(1)"), false);

  assertEquals(resolveAllowedOrigin("https://app-axia.com.br/qualquer?a=1"), "https://app-axia.com.br");
  assertEquals(resolveAllowedOrigin("https://evil.lovable.app/roubo"), DEFAULT_APP_ORIGIN);

  assertEquals(
    resolveAllowedRedirectUrl("https://evil.lovable.app/roubo", "https://evil.com", "/configuracoes"),
    `${DEFAULT_APP_ORIGIN}/configuracoes`,
  );
  assertEquals(
    resolveAllowedRedirectUrl(
      "https://app-axia.com.br/reativar?from=portal",
      "https://evil.com",
      "/configuracoes",
    ),
    "https://app-axia.com.br/reativar?from=portal",
  );
});