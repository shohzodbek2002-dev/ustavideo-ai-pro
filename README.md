# UstaVideo AI PRO V1

## Kerakli narsalar / Requirements
- Cloudflare account (Workers + KV; free tier is enough to start)
- xAI API key from console.x.ai with paid credit. **Every generation costs money**; check current prices and set a spending limit.

## Deploy
    npm i -g wrangler && wrangler login
    wrangler kv namespace create JOBS      # paste the id into wrangler.toml
    wrangler deploy
    wrangler secret put VIDEO_API_KEY      # xAI key
    wrangler secret put VIDEO_API_BASE_URL # https://api.x.ai/v1
    wrangler secret put VIDEO_MODEL        # grok-imagine-video-1.5
    wrangler secret put APP_TOKEN          # your own long random password (32+ characters)

Open the Worker URL, go to Settings, enter APP_TOKEN. On iPhone: Share > Add to Home Screen.

## API (Bearer APP_TOKEN, except health)
POST /api/video/generate, GET /api/video/status/:id, GET /api/video/history, GET /api/health

## Limits of V1
- Multi-scene makes separate clips; it does not join them.
- Videos stay on the provider's temporary URL. Download them soon (permanent storage needs R2).
- Video-to-video uses xAI edits (`grok-imagine-video`), needs a public .mp4 link, and keeps the source length and format.
- Negative prompt, style and camera are added to the prompt text.
- One shared password: this is not a multi-user system.
- Rate limit is approximate. History shows the latest 30 jobs.

## Docs used
https://docs.x.ai/developers/rest-api-reference/inference/videos.md
 
