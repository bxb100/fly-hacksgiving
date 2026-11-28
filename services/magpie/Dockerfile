FROM ghcr.io/yetone/magpie:latest

USER root
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod 755 /usr/local/bin/entrypoint.sh

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["web", "--addr", "[::]:3430", "--no-open"]
