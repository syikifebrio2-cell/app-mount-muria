import { Capacitor } from "@capacitor/core";
import { supabase } from "@/integrations/supabase/client";
import type { BookingDraft } from "@/lib/booking-draft";
import type { BookingResult } from "@/lib/booking.functions";

const ABJAD = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function buatKodeBooking() {
  let kode = "";
  for (let i = 0; i < 5; i++) kode += ABJAD[Math.floor(Math.random() * ABJAD.length)];
  return `MTR-${kode}`;
}

export function isStaticClientOnly(): boolean {
  return Capacitor.isNativePlatform();
}

export async function buatBookingClient(draft: BookingDraft): Promise<BookingResult> {
  const {
    data: { user },
    error: errAuth,
  } = await supabase.auth.getUser();
  if (errAuth || !user) {
    throw new Error("Sesi login tidak ditemukan, silakan masuk kembali");
  }

  const tanggal = draft.tanggal_naik || new Date().toISOString().slice(0, 10);
  const kode = buatKodeBooking();

  const { error: errKuota } = await supabase.rpc("pakai_kuota", {
    _jalur_id: draft.jalur_id,
    _tanggal: tanggal,
    _jumlah: draft.jumlah_pendaki,
  });
  if (errKuota) throw new Error(errKuota.message);

  const { data: bookingRow, error: errInsert } = await supabase
    .from("bookings")
    .insert({
      user_id: user.id,
      kode_booking: kode,
      jalur_id: draft.jalur_id,
      jalur_nama: draft.jalur_nama,
      tanggal_naik: tanggal,
      jam_mulai: draft.jam_mulai ?? null,
      tipe: draft.tipe,
      jumlah_pendaki: draft.jumlah_pendaki,
      pakai_ojek: draft.pakai_ojek,
      jumlah_motor: draft.jumlah_motor,
      rincian_biaya: draft.rincian,
      total_biaya: draft.total,
      metode_pembayaran: draft.metode,
      status_pembayaran: "pending",
    })
    .select()
    .single();

  if (errInsert || !bookingRow) {
    await supabase.rpc("batal_kuota", {
      _jalur_id: draft.jalur_id,
      _tanggal: tanggal,
      _jumlah: draft.jumlah_pendaki,
    });
    throw new Error(errInsert?.message ?? "Gagal membuat booking");
  }

  const anggota = [
    {
      booking_id: bookingRow.id,
      nama: draft.ketua.nama || "Ketua rombongan",
      nik: draft.ketua.nik ?? null,
      no_hp: draft.ketua.no_hp ?? null,
      golongan_darah: draft.ketua.golongan_darah ?? null,
      is_ketua: true,
    },
    ...draft.anggota
      .filter((a) => a.nama.trim())
      .map((a) => ({
        booking_id: bookingRow.id,
        nama: a.nama,
        nik: a.nik ?? null,
        no_hp: a.no_hp ?? null,
        golongan_darah: a.golongan_darah ?? null,
        is_ketua: false,
      })),
  ];
  if (anggota.length) {
    await supabase.from("booking_members").insert(anggota);
  }

  await new Promise((r) => setTimeout(r, 1200));

  const { data: lunasRow, error: errLunas } = await supabase
    .from("bookings")
    .update({ status_pembayaran: "lunas" })
    .eq("id", bookingRow.id)
    .select()
    .single();

  if (errLunas || !lunasRow) {
    throw new Error(errLunas?.message ?? "Gagal menandai pembayaran");
  }

  return lunasRow as unknown as BookingResult;
}

export async function batalBookingClient(id: string): Promise<{ ok: boolean; pesan: string }> {
  const {
    data: { user },
    error: errAuth,
  } = await supabase.auth.getUser();
  if (errAuth || !user) return { ok: false, pesan: "Sesi login tidak ditemukan" };

  const { data: b, error } = await supabase
    .from("bookings")
    .select("id,user_id,jalur_id,tanggal_naik,jumlah_pendaki,status_pembayaran,checkin_at")
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();

  if (error || !b) return { ok: false, pesan: "Booking tidak ditemukan" };
  if (b.status_pembayaran === "batal") return { ok: false, pesan: "Booking sudah dibatalkan" };
  if (b.checkin_at) return { ok: false, pesan: "Tiket sudah check-in, tidak bisa dibatalkan" };

  const hariIni = new Date().toISOString().slice(0, 10);
  if (b.tanggal_naik < hariIni) return { ok: false, pesan: "Tanggal pendakian sudah lewat" };

  const { data: up, error: errUp } = await supabase
    .from("bookings")
    .update({ status_pembayaran: "batal", status_pendakian: "dibatalkan" })
    .eq("id", b.id)
    .neq("status_pembayaran", "batal")
    .select("id");

  if (errUp || !up?.length) return { ok: false, pesan: errUp?.message ?? "Gagal membatalkan" };

  await supabase.rpc("batal_kuota", {
    _jalur_id: b.jalur_id,
    _tanggal: b.tanggal_naik,
    _jumlah: b.jumlah_pendaki,
  });

  return { ok: true, pesan: "Booking dibatalkan, kuota dikembalikan" };
}

export async function validasiTiketClient(kodeInput: string): Promise<{ ok: boolean; pesan: string }> {
  const {
    data: { user },
    error: errAuth,
  } = await supabase.auth.getUser();
  if (errAuth || !user) return { ok: false, pesan: "Sesi login tidak ditemukan" };

  const { data: isAdmin, error: errRole } = await supabase.rpc("has_role", {
    _user_id: user.id,
    _role: "admin",
  });
  if (errRole || !isAdmin) {
    return { ok: false, pesan: "Akses ditolak — hanya admin yang dapat memvalidasi tiket" };
  }

  const kode = kodeInput.trim().toUpperCase();
  const { data: booking, error: errCari } = await supabase
    .from("bookings")
    .select("id,kode_booking,jalur_nama,jumlah_pendaki,status_pembayaran,checkin_at")
    .eq("kode_booking", kode)
    .maybeSingle();

  if (errCari || !booking) {
    return { ok: false, pesan: "Kode booking tidak ditemukan" };
  }
  if (booking.status_pembayaran !== "lunas") {
    return { ok: false, pesan: "Tiket belum lunas" };
  }
  if (booking.checkin_at) {
    return { ok: false, pesan: "Tiket ini sudah check-in sebelumnya" };
  }

  const { error: errUp } = await supabase
    .from("bookings")
    .update({ checkin_at: new Date().toISOString(), status_pendakian: "berlangsung" })
    .eq("id", booking.id);

  if (errUp) {
    return { ok: false, pesan: errUp.message };
  }

  return {
    ok: true,
    pesan: `Check-in berhasil — ${booking.jalur_nama} (${booking.jumlah_pendaki} orang)`,
  };
}
