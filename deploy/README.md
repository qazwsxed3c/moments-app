# Развёртывание «Лучшие моменты» на сервере

Приложению нужен постоянный Node.js-сервер (в отличие от GitHub Pages — статика не подойдёт:
здесь работают ffmpeg, загрузка и нарезка на сервере) и **ffmpeg/ffprobe**. Для ссылок с
YouTube/VK и т.п. нужен ещё `yt-dlp`.

## Вариант 1. Docker (любой VPS с Docker)

```bash
cd moments-app
docker build -t moments-app .
docker run -d --name moments -p 8787:8787 -v moments-data:/app/data --restart unless-stopped moments-app
```

Приложение: `http://<IP-сервера>:8787`. Для HTTPS и домена добавьте Nginx/Caddy:

```caddy
# Caddyfile
moments.example.com {
    reverse_proxy 127.0.0.1:8787
    request_body {
        max_size 8GB
    }
}
```

## Вариант 2. VPS с Ubuntu (без Docker)

```bash
sudo apt update && sudo apt install -y ffmpeg curl
sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp \
  -o /usr/local/bin/yt-dlp && sudo chmod a+rx /usr/local/bin/yt-dlp
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs
```

Скопируйте папку `moments-app` на сервер и запустите под systemd:

```ini
# /etc/systemd/system/moments.service
[Unit]
Description=Best Moments video cutter
After=network.target

[Service]
WorkingDirectory=/opt/moments-app
ExecStart=/usr/bin/node server.mjs --host 0.0.0.0 --port 8787
Restart=always
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now moments
```

Затем HTTPS через Nginx/Caddy (см. выше). Диск: загруженные видео лежат в `data/jobs/` —
на сервере стоит предусмотреть место (ролик до 8 ГБ) и очистку.

## Вариант 3. Render / Railway / Fly.io

Проект уже содержит `Dockerfile` — на этих платформах достаточно указать репозиторий
и Dockerfile; порт `8787`. Обязательно подключите постоянный диск к `/app/data`
(на Render — Disk, на Railway — Volume, на Fly — `fly volumes create`).

## Проверка после установки

```bash
curl http://<сервер>:8787/api/health
# ожидается: {"ok":true,"ffmpeg":true,"ffprobe":true}
```
