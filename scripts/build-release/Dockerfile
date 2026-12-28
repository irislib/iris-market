# The Ubuntu that Linux files are built on: old enough for them to start on
# older systems. The compiler, SDK and Node come from pinned archives instead.
FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391
RUN apt-get update \
 && apt-get install --yes --no-install-recommends build-essential ca-certificates cmake git perl pkg-config python3 unzip \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --shell /bin/bash builder
USER builder
WORKDIR /home/builder
