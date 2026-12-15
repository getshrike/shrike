import { PrimitiveButton } from "../ui/button";

function Button({ label }: { label: string }) {
  return <PrimitiveButton label={label} />;
}

const buttonVariants = (tone: string) => `button-${tone}`;

export { Button, buttonVariants };
