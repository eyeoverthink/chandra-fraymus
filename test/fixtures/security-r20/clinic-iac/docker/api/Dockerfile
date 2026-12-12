FROM node:latest # V-D-LATEST
ENV API_SECRET_TOKEN=clinic-build-token-not-a-real-key # V-D-ENVSECRET
RUN curl -fsSL https://get.example.sh | sh # V-D-CURLSH
ADD https://example.com/tool.tgz /opt/ # V-D-ADDURL
USER root # V-D-ROOT
CMD ["node", "src/index.js"]
