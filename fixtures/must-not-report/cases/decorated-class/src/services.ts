function Injectable() { return (target: unknown) => target; }

@Injectable()
export class ProviderService {
  run() { return 1; }
}

export class PlainService {
  run() { return 2; }
}

export const used = 1;
