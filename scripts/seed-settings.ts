import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

async function main() {
  const { seedDefaultSettings } = await import("@/core/settings");
  const { seeded } = await seedDefaultSettings();
  if (seeded.length === 0) {
    console.log("Settings already seeded — nothing to do.");
  } else {
    console.log(`Seeded settings: ${seeded.join(", ")}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
