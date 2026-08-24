# Use lightweight Node.js LTS Alpine image
FROM node:20-alpine

# Set working directory
WORKDIR /app

# Copy package definition
COPY package.json ./

# Copy application source code
COPY . .

# Ensure configs directory exists
RUN mkdir -p configs

# Cloud Run injects PORT environment variable (default 8080)
ENV PORT=8080
EXPOSE 8080

# Start server
CMD ["node", "server.js"]
