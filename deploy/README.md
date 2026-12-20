# Развёртывание «Лучшие моменты» на сервере

Приложению нужен постоянный Node.js-сервер (в отличие от GitHub Pages — статика не подойдёт:
здесь работают ffmpeg, загрузка и нарезка на сервере) и **ffmpeg/ffprobe**. Для ссылок с
YouTube/VK и т.п. нужен ещё `yt-dlp`.

## Вариант 1. Render (бесплатно, самый простой)

Репозиторий уже готов: **https://github.com/qazwsxed3c/moments-app** (содержит `Dockerfile`
и `render.yaml`).

1. Зарегистрируйтесь на [render.com](https://render.com) (можно через GitHub).
2. **New → Blueprint** → подключите репозиторий `qazwsxed3c/moments-app`.
   Либо **New → Web Service** → выберите этот репозиторий, Dockerfile `./Dockerfile`, порт 8787.
3. Instance Type: **Free**.
4. Deploy. Первая сборка идёт 4–8 минут (в образе ставятся ffmpeg и yt-dlp).
5. Откройте адрес вида `https://moments-app-XXXX.onrender.com` и проверьте
   `https://<адрес>/api/health` → `{"ok":true,"ffmpeg":true,"ffprobe":true}`.

Ограничения бесплатного тарифа Render:
- сервис **засыпает** после простоя и будится ~30–60 с по первому запросу;
- у Free нет постоянного диска: загруженные видео и результаты живут до следующего
  редеплоя/перезапуска (сам сервис работает);
- 512 МБ памяти — комфортно для роликов примерно до 30–60 минут.

Если нужно постоянное хранилище — подключите платный Render Disk к каталогу `/app/data`.

## Вариант 2. Docker (любой VPS с Docker)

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

Скопируйте папку `moments-app` на сервер и соберите интерфейс. Повторите сборку после обновления кода:

```bash
cd /opt/moments-app
npm ci --include=dev
npm run build
```

Затем запустите приложение под systemd:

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
