const { db } = require("../../../db");
const { enqueueMirror, withTransaction } = require("../../utils/postgresMirror");

async function ensurePresensiRondaPgTable(poolOrClient) {
  await poolOrClient.query(`
    CREATE TABLE IF NOT EXISTS "presensi_ronda" (
      id SERIAL PRIMARY KEY,
      tanggal VARCHAR(50),
      nomor_rumah VARCHAR(50),
      nama_penghuni VARCHAR(255),
      waktu_input VARCHAR(100)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_presensi_ronda_unique ON "presensi_ronda"(tanggal, nomor_rumah);
  `);
}

async function ensureJadwalRondaPgTable(poolOrClient) {
  await poolOrClient.query(`
    CREATE TABLE IF NOT EXISTS "jadwal_petugas_ronda" (
      id SERIAL PRIMARY KEY,
      hari VARCHAR(20) NOT NULL,
      nomor_rumah VARCHAR(50) NOT NULL,
      nama_penghuni VARCHAR(255),
      created_at VARCHAR(100) DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(hari, nomor_rumah)
    );
    CREATE INDEX IF NOT EXISTS idx_jadwal_ronda_hari ON "jadwal_petugas_ronda"(hari);
  `);
}

function getNamaHariIndo(tanggalStr) {
  if (!tanggalStr) return "Senin";
  try {
    const hariArr = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"];
    const d = new Date(tanggalStr + "T12:00:00+07:00");
    return hariArr[d.getDay()] || "Senin";
  } catch {
    return "Senin";
  }
}

function getPresensiRondaByTanggal(tanggal) {
  return new Promise((resolve, reject) => {
    const tanggalStr = String(tanggal).slice(0, 10);

    db.all(
      "SELECT * FROM presensi_ronda WHERE tanggal = ? ORDER BY CAST(nomor_rumah AS INTEGER) ASC",
      [tanggalStr],
      (err, rows) => {
        if (err) return reject(err);
        resolve(rows || []);
      }
    );
  });
}

function savePresensiRonda(tanggal, homes = []) {
  return new Promise((resolve, reject) => {
    const tanggalStr = String(tanggal).slice(0, 10);

    db.serialize(() => {
      // Hapus presensi lama tanggal tersebut agar sinkron dengan personil yang hadir saat ini
      db.run("DELETE FROM presensi_ronda WHERE tanggal = ?", [tanggalStr], (delErr) => {
        if (delErr) console.warn("[savePresensiRonda] Warn delete:", delErr.message);

        if (!homes || homes.length === 0) {
          enqueueMirror(`presensi ronda kosong ${tanggalStr}`, async (pool) => {
            await ensurePresensiRondaPgTable(pool);
            return pool.query("DELETE FROM presensi_ronda WHERE tanggal = $1", [tanggalStr]);
          });
          return resolve({ tanggal: tanggalStr, homes: [] });
        }

        const stmt = db.prepare(
          "INSERT OR IGNORE INTO presensi_ronda (tanggal, nomor_rumah, nama_penghuni) VALUES (?, ?, ?)"
        );

        homes.forEach((item) => {
          stmt.run([tanggalStr, String(item.nomor_rumah), item.nama_penghuni || ""]);
        });

        stmt.finalize((err) => {
          if (err) return reject(err);
          db.all(
            "SELECT id, tanggal, nomor_rumah, nama_penghuni, waktu_input FROM presensi_ronda WHERE tanggal = ? ORDER BY CAST(nomor_rumah AS INTEGER) ASC",
            [tanggalStr],
            (readError, rows) => {
              if (readError) return reject(readError);
              enqueueMirror(`presensi ronda ${tanggalStr}`, (pool) =>
                withTransaction(pool, async (client) => {
                  await ensurePresensiRondaPgTable(client);
                  await client.query(
                    "DELETE FROM presensi_ronda WHERE tanggal = $1",
                    [tanggalStr],
                  );
                  for (const row of rows) {
                    await client.query(
                      `INSERT INTO presensi_ronda (id, tanggal, nomor_rumah, nama_penghuni, waktu_input)
                       VALUES ($1, $2, $3, $4, $5)
                       ON CONFLICT (id) DO UPDATE SET
                         tanggal = EXCLUDED.tanggal,
                         nomor_rumah = EXCLUDED.nomor_rumah,
                         nama_penghuni = EXCLUDED.nama_penghuni,
                         waktu_input = EXCLUDED.waktu_input`,
                      [
                        row.id,
                        row.tanggal,
                        row.nomor_rumah,
                        row.nama_penghuni,
                        row.waktu_input,
                      ],
                    );
                  }
                }),
              );
              resolve({
                tanggal: tanggalStr,
                homes: rows,
              });
            },
          );
        });
      });
    });
  });
}

function deletePersonilById(id) {
  return new Promise((resolve, reject) => {
    db.run("DELETE FROM presensi_ronda WHERE id = ?", [id], (err) => {
      if (err) reject(err);
      else {
        enqueueMirror(`hapus presensi ronda ${id}`, async (pool) => {
          await ensurePresensiRondaPgTable(pool);
          return pool.query("DELETE FROM presensi_ronda WHERE id = $1", [id]);
        });
        resolve();
      }
    });
  });
}

// Master Jadwal Ronda Mingguan
function getJadwalRondaByHari(hari) {
  return new Promise((resolve, reject) => {
    let query = "SELECT * FROM jadwal_petugas_ronda";
    const params = [];
    if (hari) {
      query += " WHERE hari = ?";
      params.push(hari);
    }
    query += " ORDER BY CASE hari WHEN 'Senin' THEN 1 WHEN 'Selasa' THEN 2 WHEN 'Rabu' THEN 3 WHEN 'Kamis' THEN 4 WHEN 'Jumat' THEN 5 WHEN 'Sabtu' THEN 6 WHEN 'Minggu' THEN 7 ELSE 8 END, CAST(nomor_rumah AS INTEGER) ASC";

    db.all(query, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows || []);
    });
  });
}

function savePersonilJadwal({ hari, nomor_rumah, nama_penghuni }) {
  return new Promise((resolve, reject) => {
    db.run(
      "INSERT OR REPLACE INTO jadwal_petugas_ronda (hari, nomor_rumah, nama_penghuni) VALUES (?, ?, ?)",
      [hari, String(nomor_rumah), nama_penghuni || ""],
      function (err) {
        if (err) return reject(err);
        const lastID = this.lastID;
        enqueueMirror(`jadwal ronda insert ${lastID}`, async (pool) => {
          await ensureJadwalRondaPgTable(pool);
          return pool.query(
            `INSERT INTO "jadwal_petugas_ronda" (hari, nomor_rumah, nama_penghuni)
             VALUES ($1, $2, $3)
             ON CONFLICT (hari, nomor_rumah) DO UPDATE SET nama_penghuni = EXCLUDED.nama_penghuni`,
            [hari, String(nomor_rumah), nama_penghuni || ""]
          );
        });
        resolve({ id: lastID, hari, nomor_rumah, nama_penghuni });
      }
    );
  });
}

function deletePersonilJadwal(id) {
  return new Promise((resolve, reject) => {
    db.get("SELECT hari, nomor_rumah FROM jadwal_petugas_ronda WHERE id = ?", [id], (selErr, existing) => {
      if (selErr) return reject(selErr);
      db.run("DELETE FROM jadwal_petugas_ronda WHERE id = ?", [id], (err) => {
        if (err) return reject(err);
        enqueueMirror(`jadwal ronda delete ${id}`, async (pool) => {
          await ensureJadwalRondaPgTable(pool);
          if (existing) {
            return pool.query(
              `DELETE FROM "jadwal_petugas_ronda" WHERE id = $1 OR (hari = $2 AND nomor_rumah = $3)`,
              [id, existing.hari, existing.nomor_rumah]
            );
          }
          return pool.query(`DELETE FROM "jadwal_petugas_ronda" WHERE id = $1`, [id]);
        });
        resolve();
      });
    });
  });
}

async function getPresensiOrJadwalByTanggal(tanggal) {
  const tanggalStr = String(tanggal).slice(0, 10);
  const namaHari = getNamaHariIndo(tanggalStr);

  const existingPresensi = await getPresensiRondaByTanggal(tanggalStr);

  if (existingPresensi && existingPresensi.length > 0) {
    return {
      tanggal: tanggalStr,
      hari: namaHari,
      isSaved: true,
      data: existingPresensi,
    };
  }

  // Jika belum ada data tersimpan untuk tanggal ini, ambil jadwal default hari tersebut
  const jadwalHari = await getJadwalRondaByHari(namaHari);
  return {
    tanggal: tanggalStr,
    hari: namaHari,
    isSaved: false,
    isDefaultJadwal: true,
    data: jadwalHari.map((j) => ({
      nomor_rumah: j.nomor_rumah,
      nama_penghuni: j.nama_penghuni,
      is_default_jadwal: true,
    })),
  };
}

module.exports = {
  savePresensiRonda,
  getPresensiRondaByTanggal,
  deletePersonilById,
  getJadwalRondaByHari,
  savePersonilJadwal,
  deletePersonilJadwal,
  getPresensiOrJadwalByTanggal,
  getNamaHariIndo,
};
