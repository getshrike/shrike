function TooltipTrigger({ label }: { label: string }) {
  return <span title={label}>{label}</span>;
}

const Tooltip = ({ label }: { label: string }) => <TooltipTrigger label={label} />;

export { Tooltip, TooltipTrigger };
export default Tooltip;
