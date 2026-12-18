import "server-only";
import { createClient } from "@supabase/supabase-js";
import { supabaseUrl } from "../supabase-config.js";
import { razorpayClient } from "./razorpay.js";
import { checkoutService } from "./service.js";

const razorpay = razorpayClient(
  process.env.RAZORPAY_KEY_ID,
  process.env.RAZORPAY_KEY_SECRET,
);
const supabaseSecret = process.env.SUPABASE_SECRET_KEY;

export const checkoutConfigured = Boolean(
  razorpay && supabaseUrl && supabaseSecret,
);
export const checkout = checkoutConfigured
  ? checkoutService(
      createClient(supabaseUrl, supabaseSecret, {
        auth: { autoRefreshToken: false, persistSession: false },
      }),
      razorpay,
    )
  : null;
