# Teknik Cloud API (cloud.teknik.sh -> 127.0.0.1:3430). Proposal: copy to /etc/nginx/sites-available/cloud.teknik.sh,
# link into sites-enabled, `nginx -t && systemctl reload nginx`, then `certbot --nginx -d cloud.teknik.sh` adds TLS
# (the DNS name already points at this server, not proxied by Cloudflare).
# Uploads stream straight to the service (it enforces the 50 MB limit and quotas itself).
# X-Real-IP / X-Forwarded-For are trusted by the service only because this proxy runs on 127.0.0.1;
# they carry the real client address for per-address rate limits.
server {
    listen 80;
    listen [::]:80;
    server_name cloud.teknik.sh;

    client_max_body_size 51m;
    add_header X-Content-Type-Options nosniff always;
    add_header Referrer-Policy no-referrer always;

    location / {
        proxy_pass http://127.0.0.1:3430;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_request_buffering off;
        proxy_buffering off;
        proxy_read_timeout 900s;
        proxy_send_timeout 900s;
    }
}
