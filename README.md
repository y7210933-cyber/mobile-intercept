# Intercept (mobile)

A small, phone-friendly intercepting proxy, in the spirit of Burp Suite, that runs as a website. Open it in Safari on your iPhone, type a site, and browse it through the tool. Turn **Intercept** on and every request the page makes is held until you **Forward** it (as is or edited), **Drop** it, or **Copy** it as raw HTTP or as a curl command. A **History** tab keeps the last 300 requests with their responses.

Only use it on sites and apps you own or have permission to test.

## How it works

- Pages load through the server at addresses like `/p/https/example.com/path`.
- The server rewrites links, forms, images and CSS in each page, and injects a small script so `fetch`, XHR, new elements and history changes also go back through the server.
- When Intercept is on, the server keeps each request waiting until you choose in the Intercept tab. Turning Intercept off sends everything that is waiting.
- Cookies a site sets are kept on the server and sent back on later requests, so logins keep working. You see them in the `Cookie:` header of each request.
- Plain Node.js 20+. The only dependencies are for the AI's JavaScript mode (puppeteer-core and a small Chromium build).

## Deploy on Render

1. In Render, choose **New > Blueprint** and pick this repository. Render reads `render.yaml`.
2. When it asks for **PASSWORD**, enter the password you want for the site. `SESSION_SECRET` is generated for you.
3. Deploy, then open the `.onrender.com` address on your iPhone and log in.
4. Optional: in Safari tap Share > **Add to Home Screen** so it opens like an app.

Manual setup instead of the Blueprint: New > Web Service, runtime Node, build command `npm install`, start command `node server.js`, health check path `/__mi/health`, and add the `PASSWORD` and `SESSION_SECRET` environment variables.

## Using it

- **Address bar:** type a site (`example.com`) or words to search (DuckDuckGo).
- **Intercept switch:** top right. While on, the Intercept tab shows each held request in an editor.
- **Let images, CSS, fonts and scripts pass:** on by default, so you only stop pages, form posts and API calls. Turn it off to hold everything.
- **Forward:** sends the request, including any edits you made to the method, path, headers or body. `Content-Length` is worked out for you.
- **Drop:** the request is never sent.
- **Copy / Copy curl:** copies the request text as it is in the editor.
- **History:** tap a row to see the full request and response, and copy either one.

## AI access (Grok, Gemini, ChatGPT, Claude, ...)

AIs that have no browser of their own can use Intercept as one. Open the **AI** tab in the app and copy the message or the link into the AI chat. The AI reads a guide at `/ai?key=...` and then works by opening addresses:

- `/ai/open?url=example.com`: the page comes back as plain text. Every link, button and field gets a number, like `[5: link "Sign in"]`.
- `/ai/click?n=5`, `/ai/type?n=3&text=hello&submit=1`, `/ai/submit`, `/ai/back`, `/ai/search?q=...` (Bing). `main=1` shows only the main content, without menus.
- **JavaScript mode:** `/ai/open?url=...&js=1` uses a real headless Chrome for apps and modern sites. Clicking and typing then work like a person, plus `/ai/scroll`, `/ai/key?key=Escape`, `/ai/wait`, `/ai/js?code=...` (run code in the page) and `/ai/screenshot`. Every request the page makes lands in History as "AI js", which shows the site's hidden API. To fit Render's free plan it skips images and fonts, keeps at most 3 tabs, and closes after 4 idle minutes.
- `/ai/find?q=...` finds words on the page. `/ai/ask?q=how do I log in` answers from the guide and points to matching parts of the page. `/ai/help` is the full guide.
- `/ai/fetch` and `/ai/send` send raw HTTP requests (like Burp Repeater), and `send?id=N` replays one from History.
- `/ai/intercept`, `/ai/pending`, `/ai/forward`, `/ai/drop`, `/ai/history`, `/ai/request`, `/ai/cookies` control the proxy.

Every answer ends with ready-made links for the next step, so chat AIs that can only open links still work (`&urls=1` adds a link for every item). Add `format=json`, or send the key in an `X-API-Key` / `Authorization: Bearer` header, to get JSON.

Other ways in:

- **MCP server:** `https://YOUR-APP.onrender.com/mcp?key=KEY` (streamable HTTP, same tools).
- **OpenAPI schema:** `https://YOUR-APP.onrender.com/ai/openapi.json` for custom GPT actions or function calling (auth: Bearer with the key).

The key is made from your password and `SESSION_SECRET`, or set `API_KEY` yourself to choose or change it. The AI's requests show in History marked "AI", and the AI shares the cookie jar with your phone. Normal mode does not run JavaScript and is fast; JavaScript mode is slower and uses more memory.

## Run locally

```
PASSWORD=choose-one node server.js
```

Then open http://localhost:3000. Set `ALLOW_LOCAL=1` if you want to proxy sites on localhost.

## Limits

- Held requests: decide within about a minute. Safari may give up on a request that waits longer, and it then shows in History as "Browser stopped waiting".
- WebSockets are not proxied.
- Pages that navigate with `location.href = "https://other-site..."` to a full address on another site leave the proxy for that page.
- Some sites check where they are running (`location.hostname`) or use service workers, and may not work fully.
- Everything (history, cookies, the queue) is kept in memory and resets when Render restarts the service. On the free plan Render sleeps the service after a while without use, so the first load can be slow.
- Pages you browse share the tool's origin. Only browse sites you trust with your logged-in tool session.
