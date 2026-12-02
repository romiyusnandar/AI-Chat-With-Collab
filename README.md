# AIChat With Colab

Antarmuka chat AI lokal pribadi untuk menjalankan model-model Hugging Face di GPU gratis Google Colab (Ollama + LiteLLM + Cloudflare Tunnel) atau endpoint OpenAI-compatible lainnya.

**Fitur utama:**
- **Langsung chat** — buka aplikasi dan langsung mulai percakapan tanpa perlu membuat karakter terlebih dahulu.
- **Pengaturan langsung dari UI** — paste URL `trycloudflare.com` baru, ganti nama model, dan atur `temperature`, `top_p`, `max_tokens`, `context_tokens`, hingga `system prompt` langsung dari drawer Pengaturan tanpa perlu restart server lokal.
- **Layout split-sidebar modern** — sidebar riwayat obrolan dengan pencarian, ubah judul, dan status koneksi Colab secara real-time (responsif menjadi drawer di HP).
- **Streaming SSE + Stop + Telemetry** — tombol **Stop** yang membatalkan request hingga ke GPU Colab, indikator kecepatan generasi (`tok/s`), dan meteran estimasi context window.
- **Edit & Regenerate pesan** — edit pesan user secara inline untuk mengirim ulang dari titik tersebut, atau ulangi balasan terakhir AI.
- **Dukungan Thinking Models** — mendukung `delta.reasoning_content` maupun tag `<think>...</think>` dengan blok lipat dan durasi berpikir, serta pilihan format thinking (`auto`, `qwen3`, `off`).
- **System Prompt per-obrolan** — atur instruksi khusus untuk obrolan tertentu tanpa mengubah pengaturan global.
- **Penyimpanan SQLite lokal** (`data/app.db`) + Auth token opsional (`APP_TOKEN`).

---

## Arsitektur

```
Browser (public/) ──HTTP+SSE──> Node/Express (server.js) ──> SQLite (data/app.db)
                                        │
                                        └──OpenAI API──> LiteLLM ──> Ollama (GPU Colab)
                                                            via Cloudflare Tunnel
```

## 1. Jalankan server LLM di Google Colab
1. Buka <https://colab.research.google.com/> dan upload/tempel `colab_server.ipynb`.
2. **Runtime → Ubah tipe runtime → GPU T4**.
3. Pilih model Hugging Face / Ollama pada variabel `MODEL`, lalu jalankan sel pertama.
4. Salin `Base URL`, `API Key`, dan `Model Name` yang tercetak.

## 2. Jalankan aplikasi lokal
```bash
npm install
cp .env.example .env   # opsional, bisa juga diatur langsung lewat UI
npm start
```
Buka <http://localhost:3000>, klik ikon **Pengaturan** di pojok kiri bawah, tempelkan **Base URL** dari Colab, klik **Tes Koneksi**, lalu **Simpan Perubahan**.
