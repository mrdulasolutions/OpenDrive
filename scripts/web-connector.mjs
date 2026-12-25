// A disposable web MCP client. Intercept the HTTPS callback inside Playwright,
// so no code, files or credentials ever leave the local test environment.
import { randomBytes, createHash } from "node:crypto";
import assert from "node:assert/strict";

export async function webConnector(page, base, button) {
  const origin = base.origin;
  assert.equal(base.hostname, "localhost");
  await button(page, "Connect AI").click();
  for (const name of ["Grok", "Claude", "Other web app", "ChatGPT"]) {
    await page.getByRole("button", { name: new RegExp("^" + name) }).first().click();
    await page.getByText(origin + "/mcp/web", {exact:true}).waitFor();
    assert.equal(await page.locator(".connect-ai-page pre").count(), 0);
  }
  await button(page, "No time limit").click();
  await button(page, "Copy URL").click();
  const resource = origin + "/mcp/web";
  const post = (url, data, token) => fetch(url, {method: "POST", headers: {
    "Content-Type": "application/json", ...(token ? {Authorization: "Bearer " + token} : {}),
  }, body: JSON.stringify(data)});
  const anonymous = await post(resource, {jsonrpc:"2.0",id:1,method:"initialize"});
  assert.equal(anonymous.status, 401);
  const metadata = anonymous.headers.get("www-authenticate").match(/resource_metadata="([^"]+)"/)[1];
  assert.equal(new URL(metadata).origin, origin);
  const discovery = await (await fetch(metadata)).json();
  assert.deepEqual(await (await fetch(origin + "/.well-known/oauth-protected-resource")).json(),discovery);
  assert.equal(discovery.resource, resource);
  assert.deepEqual(discovery.authorization_servers, [origin]);
  const issuer = await (await fetch(origin + "/.well-known/oauth-authorization-server")).json();
  assert.ok(issuer.code_challenge_methods_supported.includes("S256"));
  for (const key of ["registration_endpoint", "authorization_endpoint", "token_endpoint"]) {
    assert.equal(new URL(issuer[key]).origin, origin);
  }
  const redirect_uri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const registration = await post(issuer.registration_endpoint, {
    client_name: "Local browser QA", redirect_uris: [redirect_uri], token_endpoint_auth_method: "none",
    grant_types:["authorization_code","refresh_token"], response_types:["code"],
  });
  assert.equal(registration.status, 201);
  const {client_id} = await registration.json();
  const approve = await page.context().newPage();
  await approve.route("https://**/*", route => route.fulfill({status:200,contentType:"text/plain",body:"Local test redirect"}));
  async function decision(allow, edit = false, scope = "files offline_access") {
    const code_verifier = randomBytes(32).toString("base64url");
    const state = randomBytes(16).toString("hex");
    const query = new URLSearchParams({
      client_id, redirect_uri, resource, state, response_type:"code", scope:"files offline_access",
      code_challenge_method:"S256", code_challenge:createHash("sha256").update(code_verifier).digest("base64url"),
    });
    if (scope === null) query.delete("scope");
    else query.set("scope", scope);
    const auth = await approve.goto(issuer.authorization_endpoint + "?" + query);
    if (scope === "offline_access") return assert.equal(auth.status(),400);
    assert.equal(auth.status(), 200);
    assert.equal(auth.headers()["x-frame-options"], "DENY");
    await approve.getByRole("heading", {name:"Share files with chatgpt.com?"}).waitFor();
    if (scope === "files") {
      await approve.getByText(/15 minutes · This app did not request renewal/).waitFor();
      assert.equal(await button(approve,"No time limit").count(), 0);
      await approve.getByText("Active passes for chatgpt.com (1)").waitFor();
    } else if (allow && !edit) {
      assert.equal(await button(approve,"No time limit").getAttribute("aria-pressed"), "true");
    }
    if (allow && (edit || scope === "files")) {
      assert.ok(await button(approve,"Allow access").isDisabled());
      await approve.getByRole("combobox",{name:"Drive"}).selectOption({index:1});
      assert.ok(await button(approve,"Allow access").isEnabled());
    }
    if (edit) {
      await button(approve, "Read & edit").click();
      await button(approve, "1h").click();
      await approve.getByPlaceholder("Whole drive").fill("Notes");
    }
    const response = approve.waitForResponse(res => res.url() === origin + "/oauth/decision");
    await button(approve,allow ? "Allow access" : "Deny").click();
    const result = await response;
    assert.equal(result.status(), 200, "Consent response");
    await approve.waitForURL(redirect_uri + "**");
    const params = new URL(approve.url()).searchParams;
    assert.equal(params.get("state"), state);
    if (!allow) return assert.equal(params.get("error"),"access_denied");
    assert.ok(params.get("code"));
    return {grant_type:"authorization_code",redirect_uri,code_verifier,code:params.get("code")};
  }
  async function exchange(fields, expected = 200) {
    const res = await fetch(issuer.token_endpoint, {method:"POST",body:new URLSearchParams({client_id,resource,...fields})});
    assert.equal(res.status, expected, "OAuth " + fields.grant_type);
    return res.json();
  }
  const rpc = (token, method, params) => post(resource,{jsonrpc:"2.0",id:2,method,params},token);
  const call = async (token, name, args = {}) =>
    (await rpc(token, "tools/call", {name,arguments:args})).json();

  const reader = await exchange(await decision(true));
  assert.ok(reader.refresh_token && reader.expires_in <= 900);
  const init = await (await rpc(reader.access_token,"initialize",{protocolVersion:"2025-11-25"})).json();
  assert.equal(init.result.protocolVersion,"2025-11-25");
  const notification = await post(resource,{jsonrpc:"2.0",method:"notifications/initialized"},reader.access_token);
  assert.equal(notification.status,202);
  const tools = await (await rpc(reader.access_token,"tools/list")).json();
  assert.ok(tools.result.tools.every(t => t.annotations.readOnlyHint));
  const list = await call(reader.access_token,"list_files");
  assert.ok(JSON.parse(list.result.content[0].text).files.some(f=>f.path==="roadmap.md"));
  assert.ok((await call(reader.access_token,"write_file",{path:"no.md",content:"Denied"})).error);
  assert.ok((await call(reader.access_token,"create_sandbox_token",{})).error);
  const refreshed = await exchange({grant_type:"refresh_token",refresh_token:reader.refresh_token});
  assert.ok(refreshed.access_token);
  await button(page,"Manage access →").click();
  const pass = page.locator(".list-row").filter({hasText:"chatgpt.com (web)"});
  await pass.getByText(/No time limit/).waitFor();
  await pass.getByRole("button", {name:"Turn off"}).click();
  await pass.getByText("Turned off").waitFor();
  assert.equal((await rpc(refreshed.access_token,"tools/list")).status,401);
  await exchange({grant_type:"refresh_token",refresh_token:refreshed.refresh_token},400);
  await decision(false);
  await decision(false,false,"offline_access");
  const writer = await exchange(await decision(true,true,null));
  assert.equal((await call(writer.access_token,"write_file",{path:"Notes/first.md",content:"Hello"})).result.isError,false);
  assert.equal((await call(writer.access_token,"write_file",{path:"elsewhere.md",content:"Denied"})).result.isError,true);
  const files = JSON.parse((await call(writer.access_token,"list_files")).result.content[0].text).files;
  assert.deepEqual(files.map(f=>f.path),["Notes/first.md"]);
  const short = await exchange(await decision(true,false,"files"));
  assert.ok(!short.refresh_token && short.expires_in <= 900);
  assert.equal((await rpc(short.access_token,"tools/list")).status,200);
  await exchange({grant_type:"refresh_token",refresh_token:writer.refresh_token,scope:"offline_access"},400);
  await approve.close();

  await button(page,"Connect AI").click();
  await button(page,"Developer tools").click();
  await page.locator(".tool-card").filter({hasText:"Grok Build"}).click();
  assert.ok(await button(page,"Test MCP live").isDisabled());
  await button(page,"No time limit").click();
  await button(page,"Mint pass & fill setup").click();
  await page.locator(".minted-pass-status").getByText(/No time limit/).waitFor();
  const dev = page.locator(".connect-ai-page");
  await dev.locator(".magic-prompt-preview").waitFor();
  assert.doesNotMatch((await dev.locator("pre").allTextContents()).join(" "), /od_(?:key|sbx)_[A-Za-z0-9_-]{16}/);
  assert.equal(await dev.locator('a[href^="cursor:"], a[href*="od_sbx_"], a[href*="od_key_"]').count(), 0);
  await button(page,"Test MCP live").click();
  await page.getByRole("button",{name:/MCP Live ·/}).waitFor();
  await button(page,"Revoke").click();
  await button(page,"Mint pass & fill setup").waitFor();
  assert.ok(await button(page,"Test MCP live").isDisabled());
  console.log("PASS OAuth scopes, consent, renewal, editing, revocation, credential-free prompts and developer pass checks");
}
