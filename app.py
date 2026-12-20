import mimetypes
import os
import re
import secrets
import shutil
import socket
import sqlite3
import string
from datetime import datetime, timedelta, timezone
from pathlib import Path

from flask import (
    Flask,
    abort,
    g,
    jsonify,
    redirect,
    render_template,
    request,
    send_from_directory,
    url_for,
)
from werkzeug.exceptions import RequestEntityTooLarge
from werkzeug.middleware.proxy_fix import ProxyFix
from werkzeug.utils import secure_filename

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("DATA_DIR", str(BASE_DIR))).resolve()
DATABASE_PATH = Path(os.environ.get("DATABASE_PATH", str(DATA_DIR / "shareTemp.db"))).resolve()
UPLOAD_FOLDER = Path(os.environ.get("UPLOAD_FOLDER", str(DATA_DIR / "uploads"))).resolve()

MAX_FILE_SIZE_MB = 20
MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024
MAX_TEXT_LENGTH = 20_000
ROOM_TTL_HOURS = 24
ROOM_CODE_LENGTH = 6
# Unambiguous alphanumeric alphabet (excludes 0, O, 1, I, L)
ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
ROOM_CODE_PATTERN = re.compile(r"^[A-Z0-9]{6}$")

IMAGE_EXTENSIONS = {"png", "jpg", "jpeg", "gif", "webp"}
DOC_EXTENSIONS = {"doc", "docx", "txt", "ppt", "pptx", "zip"}
ALLOWED_EXTENSIONS = IMAGE_EXTENSIONS | {"pdf"} | DOC_EXTENSIONS

UPLOAD_FOLDER.mkdir(parents=True, exist_ok=True)

app = Flask(__name__)
# Trust reverse-proxy headers (X-Forwarded-Proto/Host) on platforms like Render/Railway
# so generated QR join URLs use https:// in production.
app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1, x_prefix=1)
app.config["MAX_CONTENT_LENGTH"] = MAX_FILE_SIZE_BYTES
app.config["UPLOAD_FOLDER"] = str(UPLOAD_FOLDER)
app.config["DATABASE"] = str(DATABASE_PATH)
app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0


@app.context_processor
def inject_asset_version():
    """Append file mtime as ?v=... so browsers always load updated CSS/JS immediately."""
    def versioned_static(filename: str) -> str:
        file_path = BASE_DIR / "static" / filename
        try:
            ver = int(file_path.stat().st_mtime)
        except OSError:
            ver = 1
        return url_for("static", filename=filename, v=ver)

    return {"versioned_static": versioned_static}


# ---------------------------------------------------------------------------
# Database helpers
# ---------------------------------------------------------------------------
def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def iso_format(dt: datetime) -> str:
    return dt.isoformat(timespec="seconds")


def get_db() -> sqlite3.Connection:
    if "db" not in g:
        conn = sqlite3.connect(app.config["DATABASE"], timeout=10)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        g.db = conn
    return g.db


@app.teardown_appcontext
def close_db(_exc=None) -> None:
    db = g.pop("db", None)
    if db is not None:
        db.close()


def init_db() -> None:
    conn = sqlite3.connect(app.config["DATABASE"], timeout=10)
    try:
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS rooms (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                room_code TEXT NOT NULL UNIQUE,
                created_at TEXT NOT NULL,
                expires_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS room_items (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                room_code TEXT NOT NULL,
                sender_name TEXT NOT NULL,
                item_type TEXT NOT NULL CHECK (item_type IN ('text', 'image', 'pdf', 'doc')),
                text_content TEXT,
                file_path TEXT,
                original_filename TEXT,
                file_size INTEGER,
                created_at TEXT NOT NULL,
                FOREIGN KEY (room_code) REFERENCES rooms (room_code) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_room_items_room_id
                ON room_items (room_code, id);
            """
        )
        conn.commit()
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
def normalize_room_code(raw_code: str) -> str | None:
    if not raw_code:
        return None
    code = raw_code.strip().upper()
    if ROOM_CODE_PATTERN.fullmatch(code):
        return code
    return None


def sanitize_sender_name(raw_name: str | None) -> str:
    if not raw_name:
        return "Guest"
    cleaned = re.sub(r"[\r\n\t]+", " ", raw_name).strip()
    cleaned = cleaned[:32]
    return cleaned if cleaned else "Guest"


def generate_unique_room_code(db: sqlite3.Connection) -> str:
    for _ in range(25):
        code = "".join(secrets.choice(ROOM_CODE_ALPHABET) for _ in range(ROOM_CODE_LENGTH))
        row = db.execute("SELECT 1 FROM rooms WHERE room_code = ?", (code,)).fetchone()
        if row is None:
            return code
    # Fallback using broader alphanumeric set if somehow exhausted
    chars = string.ascii_uppercase + string.digits
    while True:
        code = "".join(secrets.choice(chars) for _ in range(ROOM_CODE_LENGTH))
        row = db.execute("SELECT 1 FROM rooms WHERE room_code = ?", (code,)).fetchone()
        if row is None:
            return code


def get_lan_ip() -> str | None:
    """Best-effort detection of the host machine's LAN IPv4 address for mobile QR scans."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("10.255.255.255", 1))
        ip = sock.getsockname()[0]
        if ip and not ip.startswith("127."):
            return ip
    except OSError:
        return None
    finally:
        sock.close()
    return None


def build_join_url(room_code: str) -> tuple[str, bool]:
    """Return (join_url, is_localhost_fallback) suitable for scanning from another device."""
    from urllib.parse import urlsplit

    path = url_for("room_page", room_code=room_code)
    parsed = urlsplit(request.host_url)
    hostname = (parsed.hostname or "").lower()
    scheme = parsed.scheme or "http"
    port_part = f":{parsed.port}" if parsed.port else ""

    if hostname in {"127.0.0.1", "localhost", "::1"}:
        lan_ip = get_lan_ip()
        if lan_ip:
            return f"{scheme}://{lan_ip}{port_part}{path}", False
        return f"{request.host_url.rstrip('/')}{path}", True

    return f"{request.host_url.rstrip('/')}{path}", False


def room_upload_dir(room_code: str) -> Path:
    return (UPLOAD_FOLDER / room_code).resolve()


def delete_room_files(room_code: str) -> None:
    folder = room_upload_dir(room_code)
    base = UPLOAD_FOLDER.resolve()
    if folder.parent == base and folder.exists():
        shutil.rmtree(folder, ignore_errors=True)


def cleanup_expired_rooms(db: sqlite3.Connection) -> None:
    now_iso = iso_format(utc_now())
    expired_rows = db.execute(
        "SELECT room_code FROM rooms WHERE expires_at <= ?",
        (now_iso,),
    ).fetchall()
    if not expired_rows:
        return
    for row in expired_rows:
        code = row["room_code"]
        db.execute("DELETE FROM rooms WHERE room_code = ?", (code,))
        delete_room_files(code)
    db.commit()


def get_active_room(db: sqlite3.Connection, room_code: str) -> sqlite3.Row | None:
    cleanup_expired_rooms(db)
    return db.execute(
        "SELECT id, room_code, created_at, expires_at FROM rooms WHERE room_code = ?",
        (room_code,),
    ).fetchone()


def get_file_extension(filename: str) -> str:
    if "." not in filename:
        return ""
    return filename.rsplit(".", 1)[1].lower().strip()


def classify_item_type(ext: str) -> str:
    if ext in IMAGE_EXTENSIONS:
        return "image"
    if ext == "pdf":
        return "pdf"
    return "doc"


def serialize_item(row: sqlite3.Row) -> dict:
    item = {
        "id": row["id"],
        "room_code": row["room_code"],
        "sender_name": row["sender_name"],
        "item_type": row["item_type"],
        "text_content": row["text_content"],
        "original_filename": row["original_filename"],
        "file_size": row["file_size"],
        "created_at": row["created_at"],
        "file_url": None,
        "download_url": None,
    }
    if row["file_path"]:
        base_url = url_for(
            "serve_upload",
            room_code=row["room_code"],
            filename=row["file_path"],
        )
        item["file_url"] = base_url
        item["download_url"] = f"{base_url}?download=1"
    return item


# ---------------------------------------------------------------------------
# Security headers & error handlers
# ---------------------------------------------------------------------------
@app.after_request
def add_security_headers(response):
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("Referrer-Policy", "same-origin")
    return response


@app.errorhandler(RequestEntityTooLarge)
def handle_file_too_large(_err):
    return (
        jsonify(
            {
                "error": f"File exceeds the maximum allowed size of {MAX_FILE_SIZE_MB} MB.",
            }
        ),
        413,
    )


# ---------------------------------------------------------------------------
# Page routes
# ---------------------------------------------------------------------------
@app.route("/")
def index():
    error_msg = request.args.get("error", "").strip()[:200]
    notice_msg = request.args.get("notice", "").strip()[:200]
    return render_template(
        "index.html",
        error_msg=error_msg,
        notice_msg=notice_msg,
        max_file_size_mb=MAX_FILE_SIZE_MB,
    )


@app.route("/room/<room_code>")
def room_page(room_code: str):
    raw_code = room_code
    room_code = normalize_room_code(raw_code)
    if not room_code:
        return redirect(url_for("index", error=f"Invalid room code '{raw_code[:20]}'. Room codes are 6 letters or numbers."))

    db = get_db()
    room = get_active_room(db, room_code)
    if room is None:
        return redirect(url_for("index", error=f"Room {room_code} does not exist or has expired."))

    join_url, is_localhost_only = build_join_url(room_code)
    return render_template(
        "room.html",
        room_code=room_code,
        join_url=join_url,
        is_localhost_only=is_localhost_only,
        expires_at=room["expires_at"],
        max_file_size_mb=MAX_FILE_SIZE_MB,
        allowed_extensions=sorted(ALLOWED_EXTENSIONS),
    )


# ---------------------------------------------------------------------------
# API endpoints
# ---------------------------------------------------------------------------
@app.route("/api/rooms", methods=["POST"])
def create_room():
    db = get_db()
    cleanup_expired_rooms(db)

    now = utc_now()
    expires = now + timedelta(hours=ROOM_TTL_HOURS)
    room_code = generate_unique_room_code(db)

    db.execute(
        "INSERT INTO rooms (room_code, created_at, expires_at) VALUES (?, ?, ?)",
        (room_code, iso_format(now), iso_format(expires)),
    )
    db.commit()

    room_upload_dir(room_code).mkdir(parents=True, exist_ok=True)
    join_url, is_localhost_only = build_join_url(room_code)

    return (
        jsonify(
            {
                "room_code": room_code,
                "join_url": join_url,
                "is_localhost_only": is_localhost_only,
                "created_at": iso_format(now),
                "expires_at": iso_format(expires),
            }
        ),
        201,
    )


@app.route("/api/rooms/<room_code>", methods=["GET"])
def get_room_info(room_code: str):
    room_code = normalize_room_code(room_code)
    if not room_code:
        return jsonify({"error": "Invalid room code format."}), 400

    db = get_db()
    room = get_active_room(db, room_code)
    if room is None:
        return jsonify({"error": "Room not found or has expired.", "code": "ROOM_NOT_FOUND"}), 404

    join_url, is_localhost_only = build_join_url(room_code)
    return jsonify(
        {
            "room_code": room["room_code"],
            "join_url": join_url,
            "is_localhost_only": is_localhost_only,
            "created_at": room["created_at"],
            "expires_at": room["expires_at"],
        }
    )


@app.route("/api/rooms/<room_code>/items", methods=["GET"])
def list_room_items(room_code: str):
    room_code = normalize_room_code(room_code)
    if not room_code:
        return jsonify({"error": "Invalid room code."}), 400

    db = get_db()
    room = get_active_room(db, room_code)
    if room is None:
        return jsonify({"error": "Room not found or has expired.", "code": "ROOM_NOT_FOUND"}), 404

    after_id_raw = request.args.get("after_id", "0").strip()
    try:
        after_id = max(0, int(after_id_raw))
    except ValueError:
        after_id = 0

    rows = db.execute(
        """
        SELECT id, room_code, sender_name, item_type, text_content,
               file_path, original_filename, file_size, created_at
        FROM room_items
        WHERE room_code = ? AND id > ?
        ORDER BY id ASC
        """,
        (room_code, after_id),
    ).fetchall()

    return jsonify(
        {
            "room_code": room_code,
            "expires_at": room["expires_at"],
            "items": [serialize_item(row) for row in rows],
        }
    )


@app.route("/api/rooms/<room_code>/text", methods=["POST"])
def post_text_item(room_code: str):
    room_code = normalize_room_code(room_code)
    if not room_code:
        return jsonify({"error": "Invalid room code."}), 400

    db = get_db()
    if get_active_room(db, room_code) is None:
        return jsonify({"error": "Room not found or has expired.", "code": "ROOM_NOT_FOUND"}), 404

    payload = request.get_json(silent=True) or {}
    raw_text = payload.get("text_content")
    if raw_text is None:
        raw_text = payload.get("text", "")
    if not isinstance(raw_text, str):
        return jsonify({"error": "Text content must be a string."}), 400

    text_content = raw_text.strip()
    if not text_content:
        return jsonify({"error": "Message cannot be empty."}), 400
    if len(text_content) > MAX_TEXT_LENGTH:
        return (
            jsonify({"error": f"Text exceeds the maximum length of {MAX_TEXT_LENGTH:,} characters."}),
            400,
        )

    sender_name = sanitize_sender_name(payload.get("sender_name"))
    created_at = iso_format(utc_now())

    cursor = db.execute(
        """
        INSERT INTO room_items (room_code, sender_name, item_type, text_content, created_at)
        VALUES (?, ?, 'text', ?, ?)
        """,
        (room_code, sender_name, text_content, created_at),
    )
    db.commit()

    row = db.execute(
        """
        SELECT id, room_code, sender_name, item_type, text_content,
               file_path, original_filename, file_size, created_at
        FROM room_items
        WHERE id = ?
        """,
        (cursor.lastrowid,),
    ).fetchone()

    return jsonify(serialize_item(row)), 201


@app.route("/api/rooms/<room_code>/upload", methods=["POST"])
def upload_file_item(room_code: str):
    room_code = normalize_room_code(room_code)
    if not room_code:
        return jsonify({"error": "Invalid room code."}), 400

    db = get_db()
    if get_active_room(db, room_code) is None:
        return jsonify({"error": "Room not found or has expired.", "code": "ROOM_NOT_FOUND"}), 404

    if "file" not in request.files:
        return jsonify({"error": "No file was provided."}), 400

    uploaded = request.files["file"]
    original_filename = (uploaded.filename or "").strip()
    if not original_filename:
        return jsonify({"error": "Please select a valid file."}), 400

    ext = get_file_extension(original_filename)
    if ext not in ALLOWED_EXTENSIONS:
        allowed_list = ", ".join(sorted(ALLOWED_EXTENSIONS))
        return (
            jsonify({"error": f"File type '.{ext or 'unknown'}' is not allowed. Supported: {allowed_list}."}),
            400,
        )

    safe_name = secure_filename(original_filename)
    if not safe_name or "." not in safe_name:
        safe_name = f"file.{ext}"
    elif get_file_extension(safe_name) != ext:
        safe_name = f"{safe_name}.{ext}"

    stored_filename = f"{secrets.token_hex(4)}_{safe_name}"
    target_dir = room_upload_dir(room_code)
    target_dir.mkdir(parents=True, exist_ok=True)
    destination = (target_dir / stored_filename).resolve()

    if destination.parent != target_dir:
        return jsonify({"error": "Invalid file path."}), 400

    uploaded.save(destination)
    file_size = destination.stat().st_size

    if file_size == 0:
        destination.unlink(missing_ok=True)
        return jsonify({"error": "Empty files cannot be uploaded."}), 400

    if file_size > MAX_FILE_SIZE_BYTES:
        destination.unlink(missing_ok=True)
        return (
            jsonify({"error": f"File exceeds the maximum allowed size of {MAX_FILE_SIZE_MB} MB."}),
            413,
        )

    item_type = classify_item_type(ext)
    sender_name = sanitize_sender_name(request.form.get("sender_name"))
    # Keep display filename safe and readable (limit length)
    display_name = original_filename.replace("\r", "").replace("\n", "")
    display_name = os.path.basename(display_name)[:180] or safe_name
    created_at = iso_format(utc_now())

    cursor = db.execute(
        """
        INSERT INTO room_items (
            room_code, sender_name, item_type, file_path,
            original_filename, file_size, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (room_code, sender_name, item_type, stored_filename, display_name, file_size, created_at),
    )
    db.commit()

    row = db.execute(
        """
        SELECT id, room_code, sender_name, item_type, text_content,
               file_path, original_filename, file_size, created_at
        FROM room_items
        WHERE id = ?
        """,
        (cursor.lastrowid,),
    ).fetchone()

    return jsonify(serialize_item(row)), 201


@app.route("/uploads/<room_code>/<path:filename>", methods=["GET"])
def serve_upload(room_code: str, filename: str):
    room_code = normalize_room_code(room_code)
    if not room_code:
        abort(404)

    db = get_db()
    if get_active_room(db, room_code) is None:
        abort(404)

    safe_requested = os.path.basename(filename)
    if safe_requested != filename or not safe_requested:
        abort(404)

    target_dir = room_upload_dir(room_code)
    target_file = (target_dir / safe_requested).resolve()
    if target_file.parent != target_dir or not target_file.is_file():
        abort(404)

    row = db.execute(
        """
        SELECT original_filename, item_type
        FROM room_items
        WHERE room_code = ? AND file_path = ?
        """,
        (room_code, safe_requested),
    ).fetchone()
    if row is None:
        abort(404)

    force_download = request.args.get("download") == "1"
    is_inline_safe = row["item_type"] in {"image", "pdf"}
    as_attachment = force_download or not is_inline_safe

    mime_type, _ = mimetypes.guess_type(row["original_filename"] or safe_requested)
    response = send_from_directory(
        target_dir,
        safe_requested,
        as_attachment=as_attachment,
        download_name=row["original_filename"] or safe_requested,
        mimetype=mime_type or "application/octet-stream",
    )
    response.headers["Content-Security-Policy"] = "sandbox" if is_inline_safe and not as_attachment else "default-src 'none'"
    return response


@app.route("/api/rooms/<room_code>", methods=["DELETE"])
def delete_room(room_code: str):
    room_code = normalize_room_code(room_code)
    if not room_code:
        return jsonify({"error": "Invalid room code."}), 400

    db = get_db()
    room = db.execute(
        "SELECT room_code FROM rooms WHERE room_code = ?",
        (room_code,),
    ).fetchone()
    if room is None:
        delete_room_files(room_code)
        return jsonify({"error": "Room not found."}), 404

    db.execute("DELETE FROM rooms WHERE room_code = ?", (room_code,))
    db.commit()
    delete_room_files(room_code)

    return jsonify({"deleted": True, "room_code": room_code})


# Ensure database tables exist at startup (works with Flask CLI and Gunicorn too)
init_db()


def resolve_ssl_context():
    """Return SSL context tuple/adhoc when HTTPS is enabled, otherwise None."""
    use_https = os.environ.get("HTTPS", "").strip().lower() in {"1", "true", "yes"}
    ssl_cert = os.environ.get("SSL_CERT", "").strip()
    ssl_key = os.environ.get("SSL_KEY", "").strip()

    if ssl_cert and ssl_key:
        if not (Path(ssl_cert).is_file() and Path(ssl_key).is_file()):
            raise FileNotFoundError(
                f"SSL certificate or key file not found: SSL_CERT={ssl_cert!r}, SSL_KEY={ssl_key!r}"
            )
        return (ssl_cert, ssl_key)

    if use_https:
        try:
            import cryptography  # noqa: F401
        except ImportError as exc:
            raise RuntimeError(
                "HTTPS=1 with adhoc certificates requires 'cryptography'. "
                "Install it with: pip install cryptography"
            ) from exc
        return "adhoc"

    return None


if __name__ == "__main__":
    # Bind to 0.0.0.0 so phones on the same Wi-Fi can scan the QR code and connect
    port = int(os.environ.get("PORT", "5000"))
    debug = os.environ.get("FLASK_DEBUG", "1") == "1"
    ssl_context = resolve_ssl_context()
    scheme = "https" if ssl_context else "http"
    lan_ip = get_lan_ip()
    print(f" * ShareTemp local:   {scheme}://127.0.0.1:{port}")
    if lan_ip:
        print(f" * ShareTemp network: {scheme}://{lan_ip}:{port}")
    if ssl_context == "adhoc":
        print(" * Note: Self-signed HTTPS enabled. Accept the one-time browser warning to use live camera scanning.")
    app.run(host="0.0.0.0", port=port, debug=debug, ssl_context=ssl_context)
