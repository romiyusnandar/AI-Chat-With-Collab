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
npm start
```
Buka <http://localhost:3000>, klik ikon **Pengaturan** di pojok kiri bawah, tempelkan **Base URL** dari Colab, klik **Tes Koneksi**, lalu **Simpan Perubahan**. Tidak perlu edit `.env` kecuali ingin mengubah `PORT` atau mengaktifkan `APP_TOKEN`.

---

## Panduan GPU Colab, Ukuran Model, & Parameter

### 1. Rekomendasi Ukuran Model & Context Window per GPU (`Q4_K_M`)

Sesuaikan `NUM_CTX` di `colab_server.ipynb` dan **Context Window** di menu Pengaturan agar seluruh layer model muat penuh di VRAM (menghindari offload ke CPU yang bisa memicu error `524 Timeout` Cloudflare).

| GPU Colab | VRAM | Ukuran Model (`Q4_K_M`) | Context Window (`NUM_CTX`) | Max Tokens | Catatan |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **T4** *(Gratis / Pro)* | 15 GB | **7B – 9B** | `16384` | `2048 – 4096` | Paling aman & cepat di T4 |
| **T4** *(Gratis / Pro)* | 15 GB | **12B – 14B** | `4096 – 8192` | `1024 – 2048` | Matikan mode `Think` jika terasa lambat / rawan timeout |
| **L4** *(Colab Pro)* | 24 GB | **14B – 24B** | `16384` | `4096` | Sweet spot harian Colab Pro |
| **L4** *(Colab Pro)* | 24 GB | **27B – 32B** | `8192 – 12288` | `2048 – 4096` | Cocok untuk coding & reasoning berat |
| **A100** *(Colab Pro)* | 40 GB | **32B (`Q8_0`) – 50B** | `16384 – 32768` | `4096 – 8192` | Bisa juga 70B pakai quant `IQ3_M` / `Q3_K_S` |
| **G4** *(RTX PRO 6000)* | 96 GB | **27B – 72B (`Q4_K_M`/`Q6_K`)** | `32768+` | `4096 – 8192` | Muat hingga model ~120B (`Q4_K_M`) |

### 2. Rekomendasi Parameter Generasi (di Menu Pengaturan UI)

| Kebutuhan | Temperature | Top P | Top K | Max Tokens | Format Thinking |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **Coding & Debugging** | `0.2 – 0.4` | `0.85 – 0.9` | `20 – 40` | `4096` | `Auto` / `Off` |
| **Chat Harian & Penjelasan** | `0.6 – 0.7` | `0.9` | `40` | `2048 – 4096` | `Off` (lebih cepat) |
| **Reasoning / Matematika** | `0.5 – 0.6` | `0.95` | `40` | `4096 – 8192` | `Auto` atau `Qwen3` |
| **Kreatif / Brainstorming** | `0.8 – 1.0` | `0.95` | `60 – 80` | `2048 – 4096` | `Off` |

### 3. Catatan Penting Saat Memilih Model Hugging Face
- **Harus format GGUF** jika memakai `hf.co/<user>/<repo>:<quant>` di Ollama (contoh quant populer: `:Q4_K_M`, `:IQ4_XS`, `:Q6_K`).
- **Batas panjang nama repo Ollama (80 karakter):** jika nama repo di Hugging Face lebih dari 80 karakter, `ollama pull hf.co/...` akan gagal dengan `400 Bad Request: invalid model name`. Solusinya: unduh file `.gguf` langsung ke `/content/model.gguf` lalu buat model lokal lewat `Modelfile`.
- **Error `524` saat chat pertama:** biasanya karena model sedang dimuat ke VRAM atau VRAM penuh sehingga offload ke CPU. Turunkan `NUM_CTX` (misal ke `8192` di T4), matikan toggle **Think**, atau pindah ke GPU dengan VRAM lebih besar (`L4` / `G4`).
