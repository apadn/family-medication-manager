"""启动入口：HTTP 主服务 + 可选 HTTPS 监听。

浏览器只允许「安全来源」（https 或 localhost）的页面调用摄像头，
局域网里用 http://IP 打开时「扫一扫」会被直接拦掉。
所以这里额外起一个 HTTPS 端口（默认 8443），证书缺失时自动生成自签名证书，
放在 data/certs 下随数据卷持久化；不需要时可设 HTTPS_ENABLED=0 关掉。
"""
import ipaddress
import logging
import os
import socket
import threading
import time
from datetime import datetime, timedelta, timezone

import uvicorn

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("serve")

_BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_DATA_DIR = os.path.join(_BASE_DIR, "data")


def _local_ips() -> list:
    """本机局域网地址，写进证书的 SAN，手机用 https://IP 打开才不会报域名不匹配。"""
    ips = set()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ips.add(info[4][0])
    except Exception:
        pass
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.connect(("223.5.5.5", 53))
        ips.add(sock.getsockname()[0])
        sock.close()
    except Exception:
        pass
    return sorted(ip for ip in ips if not ip.startswith("127."))


def ensure_cert(cert_path: str, key_path: str) -> None:
    """没有证书就生成一张自签名证书（10 年有效）。

    容器里看到的只是内网地址，宿主机/域名的真实访问地址用 CERT_HOSTS 补充，
    例如 CERT_HOSTS=192.168.50.117,nas.local。
    """
    if os.path.exists(cert_path) and os.path.exists(key_path):
        return

    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    os.makedirs(os.path.dirname(cert_path), exist_ok=True)
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "family-medication-manager")])

    alt_names = [x509.DNSName("localhost"), x509.DNSName(socket.gethostname())]
    alt_names.append(x509.IPAddress(ipaddress.ip_address("127.0.0.1")))
    extras = [item.strip() for item in os.getenv("CERT_HOSTS", "").split(",") if item.strip()]
    seen = {"127.0.0.1", "localhost", socket.gethostname()}
    for host in _local_ips() + extras:
        if host in seen:
            continue
        seen.add(host)
        try:
            alt_names.append(x509.IPAddress(ipaddress.ip_address(host)))
        except ValueError:
            alt_names.append(x509.DNSName(host))

    now = datetime.now(timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(days=1))
        .not_valid_after(now + timedelta(days=3650))
        .add_extension(x509.SubjectAlternativeName(alt_names), critical=False)
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=False)
        .sign(key, hashes.SHA256())
    )

    with open(key_path, "wb") as f:
        f.write(
            key.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.TraditionalOpenSSL,
                serialization.NoEncryption(),
            )
        )
    os.chmod(key_path, 0o600)
    with open(cert_path, "wb") as f:
        f.write(cert.public_bytes(serialization.Encoding.PEM))
    logger.info("已生成自签名证书：%s", cert_path)


def _start_https(app, host: str, port: int, cert: str, key: str) -> bool:
    config = uvicorn.Config(
        app,
        host=host,
        port=port,
        ssl_certfile=cert,
        ssl_keyfile=key,
        log_level="info",
        lifespan="on",
    )
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, name="https-server", daemon=True)
    thread.start()

    # 等它真正绑定端口，免得把不可用的地址告诉前端
    for _ in range(60):
        if server.started:
            return True
        if not thread.is_alive():
            return False
        time.sleep(0.05)
    return server.started


def main() -> None:
    from .main import app

    host = os.getenv("HOST", "0.0.0.0")
    port = int(os.getenv("PORT", "8000"))
    https_enabled = os.getenv("HTTPS_ENABLED", "1").strip().lower() not in ("0", "false", "no", "off")
    try:
        https_port = int(os.getenv("HTTPS_PORT", "8443"))
    except ValueError:
        https_port = 8443

    cert = os.getenv("SSL_CERTFILE") or os.path.join(_DATA_DIR, "certs", "server.crt")
    key = os.getenv("SSL_KEYFILE") or os.path.join(_DATA_DIR, "certs", "server.key")

    os.environ["FMM_HTTPS_ACTIVE"] = "0"
    if https_enabled and https_port and https_port != port:
        try:
            ensure_cert(cert, key)
            if _start_https(app, host, https_port, cert, key):
                os.environ["FMM_HTTPS_ACTIVE"] = "1"
                logger.info("HTTPS 监听已就绪：https://<本机地址>:%s", https_port)
            else:
                logger.warning("HTTPS 端口 %s 没起来，摄像头扫码请改用 localhost 访问", https_port)
        except Exception as exc:  # 证书生成失败不影响主服务
            logger.warning("HTTPS 未启用（%s），摄像头扫码请改用 localhost 访问", exc)

    uvicorn.run(app, host=host, port=port, log_level="info")


if __name__ == "__main__":
    main()
