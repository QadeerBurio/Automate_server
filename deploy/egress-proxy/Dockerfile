# Egress proxy for task sandboxes: the only way out of the internal
# devos-sandbox network. CONNECT (HTTPS) to port 443 only, and only to the
# domains in allowlist; everything else is refused and logged.
FROM alpine:3.21
RUN apk add --no-cache tinyproxy
COPY tinyproxy.conf /etc/tinyproxy/tinyproxy.conf
COPY allowlist /etc/tinyproxy/allowlist
USER nobody
EXPOSE 8888
HEALTHCHECK --interval=30s --timeout=3s CMD nc -z 127.0.0.1 8888 || exit 1
ENTRYPOINT ["tinyproxy", "-d", "-c", "/etc/tinyproxy/tinyproxy.conf"]
