# Node 24 bundles OpenSSL 3.5+, whose default TLS 1.3 groups include the
# hybrid post-quantum X25519MLKEM768 key exchange. The API key travels in the
# request URL, so do not move this image back to a release with an older OpenSSL.
FROM node:24-alpine

WORKDIR /app

# Copy package.json and package-lock.json
COPY package*.json ./

# Install only production dependencies
RUN npm ci --only=production

# Copy source files
COPY . .

# Set environment variables
ENV NODE_ENV=production

# Command to run the application
ENTRYPOINT ["node", "src/index.js"]

# Set default arguments
CMD []

# Document that the service uses stdin/stdout for communication
LABEL org.opencontainers.image.description="WebScraping.AI MCP Server - Model Context Protocol server for WebScraping.AI API"
LABEL org.opencontainers.image.source="https://github.com/webscraping-ai/webscraping-ai-mcp-server"
LABEL org.opencontainers.image.licenses="MIT"
