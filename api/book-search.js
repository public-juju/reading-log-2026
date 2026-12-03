// Vercel serverless function: book search proxy.
//
// Sources (both optional, at least one key required):
//   NL_CERT_KEY          국립중앙도서관 ISBN 서지정보 API  -> 페이지 수, 가격, 저자 등
//   KAKAO_REST_API_KEY   카카오(다음) 책 검색 API          -> 표지, 줄거리, 검색 정확도
//                        (신규 사용 2027-01-02 중단, 2027-04-02 종료 예정)
//
// 동작:
//  - 카카오가 있으면 카카오 결과를 기본 목록으로 쓰고, 국립중앙도서관에서
//    ISBN으로 페이지 수를 채워 넣음.
//  - 카카오가 없거나 실패하면 국립중앙도서관 결과만 사용(표지는 TITLE_URL).
//
// Usage:
//   GET /api/book-search?action=search&query=제목
//   GET /api/book-search?action=cover&url=<encoded cover image url>
//   GET /api/book-search?action=debug&query=제목   (NL 원본 응답 확인용)

const KAKAO_URL = "https://dapi.kakao.com/v3/search/book";
const NL_URL = "https://www.nl.go.kr/seoji/SearchApi.do";

function pickDocs(data) {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  for (const k of ["docs", "DOCS", "doc", "result", "RESULT", "items", "list"]) {
    if (Array.isArray(data[k])) return data[k];
  }
  return [];
}

function parsePages(v) {
  if (v == null) return null;
  const m = String(v).match(/\d+/);
  if (!m) return null;
  const n = parseInt(m[0], 10);
  return n > 0 && n < 10000 ? n : null;
}

function parsePrice(v) {
  if (v == null || v === "") return null;
  const n = parseInt(String(v).replace(/[^\d]/g, ""), 10);
  return n > 0 ? n : null;
}

async function nlQuery(key, params) {
  const qs = new URLSearchParams({
    cert_key: key,
    result_style: "json",
    page_no: "1",
    page_size: "20",
    ...params,
  });
  const r = await fetch(`${NL_URL}?${qs.toString()}`);
  const text = await r.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (e) {
    /* leave null */
  }
  return { status: r.status, text, data };
}

function nlToItem(d) {
  return {
    title: d.TITLE || "",
    author: d.AUTHOR || "",
    publisher: d.PUBLISHER || "",
    pubDate: String(d.PUBLISH_PREDATE || d.INPUT_DATE || "").slice(0, 8),
    cover: d.TITLE_URL || "",
    isbn: d.EA_ISBN || d.SET_ISBN || "",
    priceStandard: parsePrice(d.PRE_PRICE) || parsePrice(d.REAL_PRICE),
    description: d.BOOK_INTRODUCTION || d.BOOK_SUMMARY || "",
    pages: parsePages(d.PAGE),
  };
}

async function searchNL(key, q) {
  const { data } = await nlQuery(key, { title: q, ebook_yn: "N", page_size: "30" });
  return pickDocs(data).map(nlToItem).filter((i) => i.title);
}

async function pagesByIsbn(key, isbn13) {
  if (!isbn13) return null;
  try {
    const { data } = await nlQuery(key, { isbn: isbn13, page_size: "5" });
    for (const d of pickDocs(data)) {
      const p = parsePages(d.PAGE);
      if (p) return p;
    }
  } catch (e) {
    /* ignore */
  }
  return null;
}

async function searchKakao(key, q) {
  const r = await fetch(`${KAKAO_URL}?target=title&size=15&query=${encodeURIComponent(q)}`, {
    headers: { Authorization: `KakaoAK ${key}` },
  });
  if (!r.ok) throw new Error(`카카오 API 오류 (${r.status})`);
  const data = await r.json();
  return (data.documents || []).map((d) => {
    const isbns = (d.isbn || "").split(" ").filter(Boolean);
    const isbn13 = isbns.find((s) => s.length === 13) || isbns[0] || "";
    return {
      title: d.title || "",
      author: (d.authors || []).join(", "),
      publisher: d.publisher || "",
      pubDate: (d.datetime || "").slice(0, 10).replace(/-/g, ""),
      cover: d.thumbnail || "",
      isbn: isbn13,
      priceStandard: d.price || d.sale_price || null,
      description: d.contents || "",
      pages: null,
    };
  });
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  const KAKAO_KEY = process.env.KAKAO_REST_API_KEY;
  const NL_KEY = process.env.NL_CERT_KEY;
  const { action, query, url } = req.query || {};

  try {
    if (action === "search" || action === "debug") {
      if (!KAKAO_KEY && !NL_KEY) {
        res.status(500).json({
          error: "NL_CERT_KEY(또는 KAKAO_REST_API_KEY)가 설정되지 않았어요. Vercel 환경변수를 확인해주세요.",
        });
        return;
      }
      const q = (query || "").trim();
      if (!q) {
        res.status(400).json({ error: "query가 필요해요." });
        return;
      }

      if (action === "debug") {
        if (!NL_KEY) {
          res.status(400).json({ error: "NL_CERT_KEY 없음" });
          return;
        }
        const out = await nlQuery(NL_KEY, { title: q, page_size: "2" });
        res.status(200).json({ status: out.status, raw: out.text.slice(0, 1500) });
        return;
      }

      let items = [];
      let kakaoErr = null;
      if (KAKAO_KEY) {
        try {
          items = await searchKakao(KAKAO_KEY, q);
        } catch (e) {
          kakaoErr = String(e.message || e);
        }
      }

      if (NL_KEY) {
        if (items.length) {
          // enrich pages by ISBN (title search first, then per-ISBN fallback)
          let nlItems = [];
          try {
            nlItems = await searchNL(NL_KEY, q);
          } catch (e) {
            /* ignore */
          }
          const byIsbn = {};
          nlItems.forEach((n) => {
            if (n.isbn && n.pages) byIsbn[n.isbn] = n.pages;
          });
          await Promise.all(
            items.map(async (it) => {
              it.pages = byIsbn[it.isbn] || (await pagesByIsbn(NL_KEY, it.isbn));
            })
          );
        } else {
          try {
            items = await searchNL(NL_KEY, q);
          } catch (e) {
            if (kakaoErr) {
              res.status(502).json({ error: kakaoErr });
              return;
            }
          }
        }
      } else if (kakaoErr) {
        res.status(502).json({ error: kakaoErr });
        return;
      }

      res.status(200).json({ items });
      return;
    }

    if (action === "cover") {
      const coverUrl = (url || "").trim();
      if (!coverUrl) {
        res.status(400).json({ error: "url이 필요해요." });
        return;
      }
      try {
        const coverRes = await fetch(coverUrl, {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
          },
        });
        if (coverRes.ok) {
          const buf = Buffer.from(await coverRes.arrayBuffer());
          const contentType = coverRes.headers.get("content-type") || "image/jpeg";
          res.status(200).json({ cover: `data:${contentType};base64,${buf.toString("base64")}` });
        } else {
          res.status(200).json({ cover: coverUrl });
        }
      } catch (e) {
        res.status(200).json({ cover: coverUrl });
      }
      return;
    }

    res.status(400).json({ error: "action은 search 또는 cover 이어야 해요." });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
};
