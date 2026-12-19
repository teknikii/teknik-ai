# Teknik on the web, public: the Teknik app as static files, no backend. Runs in "your own AI" mode.
server {
    server_name chat.teknik.sh;
    root /srv/apps/teknik-ai/app;
    index index.html;

    add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' https: http:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" always;
    add_header X-Content-Type-Options nosniff always;
    add_header Referrer-Policy same-origin always;

    location ^~ /dev/ { return 404; }
    location ^~ /api/ { default_type application/json; return 404 '{"error":"no core here"}'; }
    location = /sw.js { add_header Cache-Control "no-cache"; add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' https: http:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" always; try_files $uri =404; }
    location = /index.html { add_header Cache-Control "no-cache"; add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' https: http:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" always; add_header X-Frame-Options DENY always; }
    location ~* \.webmanifest$ { types { application/manifest+json webmanifest; } }
    location / { try_files $uri $uri/ /index.html; }

    listen [::]:443 ssl; # managed by Certbot
    listen 443 ssl; # managed by Certbot
    ssl_certificate /etc/letsencrypt/live/chat.teknik.sh/fullchain.pem; # managed by Certbot
    ssl_certificate_key /etc/letsencrypt/live/chat.teknik.sh/privkey.pem; # managed by Certbot
    include /etc/letsencrypt/options-ssl-nginx.conf; # managed by Certbot
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem; # managed by Certbot

}

server {
    if ($host = chat.teknik.sh) {
        return 301 https://$host$request_uri;
    } # managed by Certbot


    listen 80;
    listen [::]:80;
    server_name chat.teknik.sh;
    return 404; # managed by Certbot


}