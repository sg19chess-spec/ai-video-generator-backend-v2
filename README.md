# AI Video Generator Backend

Express.js backend for AI video generation with Supabase Storage, featuring authentication, rate limiting, and security controls.

## Features

- 🔒 **API Key Authentication** - Secure endpoints with API key validation
- 🚦 **Rate Limiting** - Prevent abuse with configurable rate limits
- 🎨 **Image Enhancement** - Uses Google Gemini 2.5 Flash for quality enhancement
- 📹 **Video Generation** - Multi-angle video creation pipeline
- 🔐 **CORS Protection** - Configurable origin restrictions
- 📊 **Request Logging** - Security audit trails

## Authentication

All API endpoints are protected with API key authentication. Include your API key in requests using either:

**Option 1: X-API-Key Header**
```bash
curl -X POST https://your-api.com/api/generate-video \
  -H "X-API-Key: your-api-key-here" \
  -F "frontImage=@front.jpg" \
  -F "backImage=@back.jpg"
```

**Option 2: Authorization Bearer Token**
```bash
curl -X POST https://your-api.com/api/generate-video \
  -H "Authorization: Bearer your-api-key-here" \
  -F "frontImage=@front.jpg" \
  -F "backImage=@back.jpg"
```

## Setup

1. **Clone and install dependencies**
   ```bash
   npm install
   ```

2. **Configure environment variables**
   ```bash
   cp .env.example .env
   ```

3. **Generate API keys**
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

4. **Update .env file**
   ```env
   # Supabase Configuration
   SUPABASE_URL=https://your-project.supabase.co
   SUPABASE_SERVICE_KEY=your-service-key

   # Google Gemini API Key
   NANO_BANANA_KEY=your-gemini-key

   # API Keys (comma-separated)
   API_KEYS=generated-key-1,generated-key-2

   # Frontend URLs (comma-separated or *)
   FRONTEND_URL=http://localhost:3000,https://yourdomain.com

   # Port
   PORT=3000
   ```

5. **Start the server**
   ```bash
   npm start        # Production
   npm run dev      # Development with auto-reload
   ```

## API Endpoints

### POST `/api/generate-video`

Generate a video from front and back clothing images.

**Authentication:** Required (API Key)

**Rate Limit:** 5 requests per minute per API key

**Request:**
- `frontImage` (file): Front view image (JPG/PNG, max 10MB)
- `backImage` (file): Back view image (JPG/PNG, max 10MB)

**Response:** Server-Sent Events (SSE) stream with progress updates

```javascript
// Example SSE events:
data: {"step":1,"progress":10,"message":"Uploading images...","status":"processing"}
data: {"step":2,"progress":25,"message":"Enhancing quality...","status":"processing"}
data: {"step":3,"progress":50,"message":"Generating side angles...","status":"processing"}
data: {"step":4,"progress":80,"message":"Creating video...","status":"processing"}
data: {"step":5,"progress":100,"status":"complete","result":{...}}
```

**Error Responses:**
- `401 Unauthorized` - Missing API key
- `403 Forbidden` - Invalid API key
- `429 Too Many Requests` - Rate limit exceeded
- `500 Internal Server Error` - Processing error

### GET `/health`

Health check endpoint (no authentication required).

**Response:**
```json
{
  "status": "ok",
  "timestamp": "2025-10-06T12:00:00.000Z"
}
```

## Security Features

### API Key Authentication
- Validates API keys from environment variables
- Supports multiple keys for different clients
- Keys can be rotated without downtime

### Rate Limiting
- In-memory rate limiting (5 req/min by default)
- Per-API-key tracking
- Configurable limits per endpoint
- Production-ready for Redis integration

### CORS Protection
- Configurable allowed origins
- Blocks unauthorized domains
- Supports multiple frontend URLs

### Request Logging
- Logs all authenticated requests
- Includes timestamp, IP, and masked API key
- Audit trail for security monitoring

## Cost Tracking

Each video generation request incurs:
- **Image Enhancement:** $0.08 (2 images × $0.04)
- **Side Angle Generation:** $0.12
- **Video Creation:** $1.27
- **Total:** ~$1.47 per request

## Production Deployment

### Railway / Heroku / Vercel

1. Set environment variables in platform dashboard
2. Deploy from Git repository
3. Platform will auto-detect `package.json` and run `npm start`

### Docker

```dockerfile
FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --production
COPY . .
EXPOSE 3000
CMD ["npm", "start"]
```

### Security Best Practices

1. **Never commit `.env` file** - Contains sensitive keys
2. **Rotate API keys regularly** - Update `API_KEYS` env variable
3. **Use HTTPS in production** - Enable SSL/TLS
4. **Enable Redis for rate limiting** - Replace in-memory store for multi-instance deployments
5. **Monitor logs** - Set up log aggregation for security auditing
6. **Restrict CORS origins** - Never use `*` in production

## Generating Secure API Keys

```bash
# Generate a single key
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# Generate multiple keys
node -e "for(let i=0; i<5; i++) console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## Troubleshooting

**401 Unauthorized**
- Ensure `X-API-Key` or `Authorization` header is included
- Verify the key matches one in `API_KEYS` env variable

**403 Forbidden**
- API key format is correct but not authorized
- Check `API_KEYS` environment variable

**429 Too Many Requests**
- Rate limit exceeded (5 req/min default)
- Wait for rate limit window to reset
- Check `retryAfter` seconds in response

**CORS Error**
- Add your frontend URL to `FRONTEND_URL` env variable
- Ensure URLs include protocol (http/https)

## License

MIT
