// src/prisma/seed.ts
// Idempotent development seed. Re-running never creates duplicate restaurants
// and never overwrites data that an operator changed after first boot.

import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { createId } from "@paralleldrive/cuid2";

const prisma = new PrismaClient();

async function main() {
  console.log("🌱 Seeding (idempotent)...");

  const restaurant = await prisma.restaurant.upsert({
    where: { slug: "stone-age-grill" },
    update: {}, // do not clobber a live restaurant's name/timezone
    create: {
      id: createId(),
      name: "Stone Age Grill",
      slug: "stone-age-grill",
      timezone: "Asia/Kolkata",
      currency: "₹",
    },
  });

  const users = [
    { name: "Admin",     email: "admin@pos.dev",   password: "admin1234",   role: "ADMIN" as const },
    { name: "Staff One", email: "staff@pos.dev",   password: "staff1234",   role: "STAFF" as const },
    { name: "Kitchen",   email: "kitchen@pos.dev", password: "kitchen1234", role: "KITCHEN" as const },
  ];

  for (const u of users) {
    await prisma.user.upsert({
      where: { restaurantId_email: { restaurantId: restaurant.id, email: u.email } },
      update: {},
      create: {
        id: createId(),
        restaurantId: restaurant.id,
        name: u.name,
        email: u.email,
        passwordHash: await bcrypt.hash(u.password, 12),
        role: u.role,
      },
    });
  }

  const tableLabels = ["T-01","T-02","T-03","T-04","Bar-1","Bar-2"];
  for (const [i, label] of tableLabels.entries()) {
    const id = `seed_table_${i + 1}`;
    await prisma.restaurantTable.upsert({
      where: { id },
      update: {},
      create: { id, restaurantId: restaurant.id, label, capacity: 4 },
    });
  }

  const categories = [
    { id: "seed_cat_starters", name: "Starters", sortOrder: 1 },
    { id: "seed_cat_mains",    name: "Mains",    sortOrder: 2 },
    { id: "seed_cat_drinks",   name: "Drinks",   sortOrder: 3 },
    { id: "seed_cat_desserts", name: "Desserts", sortOrder: 4 },
  ];
  for (const c of categories) {
    await prisma.category.upsert({
      where: { id: c.id },
      update: {},
      create: { ...c, restaurantId: restaurant.id },
    });
  }

  const products = [
    { id: "seed_prod_01", categoryId: "seed_cat_starters", name: "Garlic Bread",         priceCents: 18000, taxRatePct: 5  },
    { id: "seed_prod_02", categoryId: "seed_cat_starters", name: "Soup of the Day",      priceCents: 22000, taxRatePct: 5  },
    { id: "seed_prod_03", categoryId: "seed_cat_starters", name: "Bruschetta",           priceCents: 24000, taxRatePct: 5  },
    { id: "seed_prod_04", categoryId: "seed_cat_mains",    name: "Grilled Chicken",      priceCents: 52000, taxRatePct: 12 },
    { id: "seed_prod_05", categoryId: "seed_cat_mains",    name: "Paneer Tikka Masala",  priceCents: 42000, taxRatePct: 12 },
    { id: "seed_prod_06", categoryId: "seed_cat_mains",    name: "Dal Makhani",          priceCents: 32000, taxRatePct: 12 },
    { id: "seed_prod_07", categoryId: "seed_cat_mains",    name: "Fish & Chips",         priceCents: 58000, taxRatePct: 12 },
    { id: "seed_prod_08", categoryId: "seed_cat_drinks",   name: "Fresh Lime Soda",      priceCents:  8000, taxRatePct: 5  },
    { id: "seed_prod_09", categoryId: "seed_cat_drinks",   name: "Masala Chai",          priceCents:  4000, taxRatePct: 5  },
    { id: "seed_prod_10", categoryId: "seed_cat_drinks",   name: "Cold Coffee",          priceCents: 12000, taxRatePct: 5  },
    { id: "seed_prod_11", categoryId: "seed_cat_desserts", name: "Gulab Jamun",          priceCents: 14000, taxRatePct: 5  },
    { id: "seed_prod_12", categoryId: "seed_cat_desserts", name: "Brownie + Ice Cream",  priceCents: 18000, taxRatePct: 5  },
  ];
  for (const p of products) {
    await prisma.product.upsert({
      where: { id: p.id },
      update: {},
      create: { ...p, restaurantId: restaurant.id },
    });
  }

  console.log("✅ Seed done (safe to re-run).");
  console.log(`   Restaurant : ${restaurant.name} (${restaurant.id})`);
  console.log("   Admin      : admin@pos.dev / admin1234");
  console.log("   Staff      : staff@pos.dev / staff1234");
  console.log("   Kitchen    : kitchen@pos.dev / kitchen1234");
}

main()
  .catch((err) => {
    console.error("❌ Seed failed:", err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
