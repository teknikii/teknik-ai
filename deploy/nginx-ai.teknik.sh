# Teknik AI Core. SSE and WebSocket friendly: no buffering, long timeouts.
map $http_upgrade $teknik_ai_conn { default upgrade; '' ''; }
server {
    listen 80;
    listen [::]:80;
    server_name ai.teknik.sh;

    client_max_body_size 50m;

    location / {
        proxy_pass http://127.0.0.1:3420;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $teknik_ai_conn;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
