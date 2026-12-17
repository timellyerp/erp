import { ImageResponse } from "next/og";

// Link-preview card (WhatsApp, Slack, LinkedIn, X, iMessage…). Next.js serves this at
// /opengraph-image and adds the og:image / og:image:width / og:image:height tags for it.
export const alt = "Timelly - School ERP & Management Software";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function OpengraphImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          padding: "0 96px",
          background: "linear-gradient(135deg, #28143F 0%, #3B1F5C 60%, #1E0F30 100%)",
          color: "#FFFFFF",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 36 }}>
          {/* Timelly "T" mark, redrawn from public/whitetimellylogo.png */}
          <svg width="150" height="150" viewBox="0 0 100 100">
            <circle cx="50" cy="50" r="50" fill="#7FC344" />
            <polygon points="42.2,27.2 74.2,27.2 74.2,43.6 26.1,43.6" fill="#FFFFFF" />
            <polygon points="42.2,43.6 42.2,72.8 26.1,72.8 26.1,59.7" fill="#FFFFFF" />
          </svg>
          <div style={{ fontSize: 120, fontWeight: 700, letterSpacing: -3 }}>Timelly</div>
        </div>
        <div style={{ marginTop: 44, fontSize: 48, fontWeight: 600, color: "#7FC344" }}>
          School ERP &amp; Management Software
        </div>
        <div style={{ marginTop: 20, fontSize: 32, color: "#D8CCE8", maxWidth: 1040 }}>
          Fees, attendance, exams, staff and parent updates, all in one place.
        </div>
      </div>
    ),
    size
  );
}
