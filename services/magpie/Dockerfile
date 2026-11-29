FROM golang:1.24-alpine AS guard-builder

WORKDIR /src
COPY cmd/ingress-guard/go.mod cmd/ingress-guard/main.go ./
RUN CGO_ENABLED=0 go build -ldflags="-s -w" -o /ingress-guard .

FROM ghcr.io/yetone/magpie:latest

USER root
COPY --from=guard-builder /ingress-guard /usr/local/bin/ingress-guard
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod 755 /usr/local/bin/ingress-guard /usr/local/bin/entrypoint.sh

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["web", "--addr", "127.0.0.1:3431", "--no-open"]
