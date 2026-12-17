FROM golang:1.25-alpine AS builder
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/flare-reflector ./cmd/flare-reflector

FROM alpine:3.21
RUN apk add --no-cache ca-certificates rsync
COPY --from=builder /out/flare-reflector /usr/local/bin/flare-reflector
ENTRYPOINT ["flare-reflector"]
CMD ["sync", "--concurrency=4"]
